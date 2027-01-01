// #4213: learning runs later, in passes, from the Chat's own stored messages. Real UiStore, real
// vault, a fake model port that answers the salience call the way a model following the production
// prompt would. No network.

import { chatTurnEndAnswerFingerprint } from "@oscharko-dev/keiko-contracts/bff-wire";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  createMemoryVault,
  MemoryStorageError,
  type MemoryVaultStore,
} from "@oscharko-dev/keiko-memory-vault";
import { createInMemoryEvidenceStore } from "@oscharko-dev/keiko-evidence";
import type { CodingWorkbenchMode, NormalizedResponse } from "@oscharko-dev/keiko-contracts";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import type {
  ConversationId,
  MemoryRecord,
  ProjectId,
  WorkspaceId,
} from "@oscharko-dev/keiko-contracts/memory";
import type {
  OpenAIEmbeddingOutcome,
  OpenAIEmbeddingRequest,
} from "@oscharko-dev/keiko-model-gateway";

import { buildRedactor, createRunRegistry, type UiHandlerDeps } from "./index.js";
import { createInMemoryUiStore, createNodeUiStore, type UiStore } from "./store/index.js";
import { rewindSchemaFixture } from "./store/legacySchemaTestFixture.js";
import { runSerializedChatTurn } from "./chat-turn-serializer.js";
import { buildMemoryResult, type SendDesktopChatRequest } from "./chat-handlers.js";
import {
  conversationMemoryScopes,
  LOCAL_CONVERSATION_MEMORY_USER_ID,
  type ConversationMemoryRuntimeContext,
} from "./memory-conversation-context.js";
import {
  disposeMemoryLearningRuntime,
  markCommittedTurnForLearning,
  memoryLearningRuntime,
  planLearningTurns,
} from "./memory-learning.js";
import type { MemoryLearningPosition, PendingLearningMessage } from "./store/chatMemoryLearning.js";
import { forgetStatementNotLearned, handleDeleteMemory } from "./memory-handlers.js";
import { API_ROUTES, type RouteContext } from "./routes.js";
import { mockRequest, mockResponse } from "./_support.js";
import { learnStoredTurn } from "./memory-salience.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import { stateMemoryDecision, withMemoryAllowed } from "./test-support/memory-on-store.js";

const USER_SAID = "User said:\n";

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

// A plain Chat message: no workflow run is attached to it.
const NO_RUN = {
  runId: undefined,
  workflowId: undefined,
  workflowStatus: undefined,
  shortResult: undefined,
  taskType: undefined,
} as const;

// The scripted learner plays the model's part: it names a shown fact as updated when the two share
// at least three leading words and differ only in their last. Code never draws that conclusion
// itself (#4205 L4).
function updatedFact(fact: string, content: string): number | null {
  const head = (text: string): string => text.split(" ").slice(0, -1).join(" ");
  const shown = [...content.matchAll(/^(\d+)\. (.+)$/gmu)];
  const sharesHead = (body: string): boolean =>
    body !== fact && head(fact).split(" ").length >= 3 && head(body) === head(fact);
  const match = shown.find(([, , body]) => sharesHead(body ?? ""));
  return match === undefined ? null : Number(match[1]);
}

// The turns of a learner call: each turn's number and the person's words (#4844).
function windowTurns(content: string): readonly { readonly turn: number; readonly said: string }[] {
  const blocks = content.matchAll(
    /^Turn (\d+)[^\n]*\nUser said:\n([\s\S]*?)(?=\nAssistant answered|\n\nTurn \d+|$(?![\s\S]))/gmu,
  );
  return [...blocks].map(([, turn, said]) => ({ turn: Number(turn), said: said ?? "" }));
}

function salienceAnswer(content: string): string {
  const firstTurn = content.search(/^Turn 1\b/mu);
  const known = content.slice(0, Math.max(firstTurn, 0));
  const items: { readonly body: string; readonly [key: string]: unknown }[] = [];
  for (const { turn, said } of windowTurns(content)) {
    for (const fact of said.split(/(?<=[.!?])\s+/u).filter((line) => line.startsWith("I "))) {
      const related = updatedFact(fact, known);
      // A fact an earlier turn of the same call stated is named by its place in the answer.
      const earlierAt =
        related === null
          ? items.findIndex((item) => updatedFact(fact, `1. ${item.body}`) !== null)
          : -1;
      const changes = related !== null || earlierAt !== -1;
      items.push({
        turn,
        body: fact,
        evidence: fact,
        about: "self",
        type: "fact",
        relation: changes ? "update" : "new",
        related,
        earlier: earlierAt === -1 ? null : earlierAt + 1,
      });
    }
  }
  return JSON.stringify({ items });
}

function response(modelId: string, content: string): NormalizedResponse {
  return {
    modelId,
    content,
    finishReason: "stop",
    toolCalls: [],
    structuredOutput: null,
    usage: {
      requestId: "learning-test",
      promptTokens: 7,
      completionTokens: 3,
      latencyMs: 11,
      costClass: "high",
    },
  };
}

interface FakeLearner {
  readonly port: ModelPort;
  readonly calls: () => number;
}

function fakeLearner(): FakeLearner {
  let calls = 0;
  return {
    port: {
      call(request): Promise<NormalizedResponse> {
        calls += 1;
        const user = request.messages.at(-1)?.content ?? "";
        return Promise.resolve(
          response(request.modelId, salienceAnswer(typeof user === "string" ? user : "")),
        );
      },
    },
    calls: () => calls,
  };
}

let dirs: string[] = [];
let vaults: MemoryVaultStore[] = [];
let stores: UiStore[] = [];

beforeEach(() => {
  dirs = [];
  vaults = [];
  stores = [];
});

afterEach(() => {
  vi.useRealTimers();
  resetServerLogger();
  for (const store of stores) disposeMemoryLearningRuntime({ store });
  for (const vault of vaults) vault.close();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  dirs.push(dir);
  return dir;
}

function makeVault(dir = tempDir("keiko-learning-vault-")): MemoryVaultStore {
  const vault = createMemoryVault({ memoryDir: dir, redactString: (s) => s });
  vaults.push(vault);
  return vault;
}

function makeDeps(overrides: Partial<UiHandlerDeps> = {}): UiHandlerDeps {
  const store = overrides.store ?? withMemoryAllowed(createInMemoryUiStore());
  stores.push(store);
  return {
    config: undefined,
    configPresent: false,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => fakeLearner().port,
    memoryVault: makeVault(),
    ...overrides,
    store,
  };
}

function toggleableErasureAudit(): {
  readonly evidenceStore: NonNullable<UiHandlerDeps["evidenceStore"]>;
  readonly allow: (allowed: boolean) => void;
} {
  let writable = true;
  return {
    allow: (allowed): void => {
      writable = allowed;
    },
    evidenceStore: {
      put: (_id, json): string => {
        if (!writable && json === "[]") throw new Error("synthetic audit preflight failure");
        return "";
      },
      list: () => [],
      get: () => undefined,
      delete: () => undefined,
    },
  };
}

interface ChatFixture {
  readonly chatId: string;
  readonly projectPath: string;
}

function makeChat(deps: UiHandlerDeps): ChatFixture {
  const projectPath = tempDir("keiko-learning-project-");
  deps.store.createProject(projectPath);
  const chat = deps.store.createChat(projectPath, "Learning", "gpt-test");
  return { chatId: chat.id, projectPath };
}

let clock = 1_700_000_000_000;

// Writes a committed turn and returns the time its user message carries.
function writeTurnAt(deps: UiHandlerDeps, chat: ChatFixture, text: string): number {
  writeTurn(deps, chat, text);
  return clock;
}

// A committed turn, as the Chat writes it: the person's message, the answer, and the mark the turn
// leaves when memory was on.
function writeTurn(
  deps: UiHandlerDeps,
  chat: ChatFixture,
  text: string,
  memoryOn = true,
  mode?: CodingWorkbenchMode,
): { readonly userId: string; readonly assistantId: string } {
  clock += 1_000;
  const user = deps.store.createMessage({
    ...NO_RUN,
    chatId: chat.chatId,
    role: "user",
    content: text,
    timestamp: clock,
  });
  const assistant = deps.store.createMessage({
    ...NO_RUN,
    chatId: chat.chatId,
    role: "assistant",
    content: "Noted.",
    timestamp: clock + 1,
  });
  if (memoryOn) {
    memoryLearningRuntime(deps).noteTurn(
      { messageId: user.id, surface: "desktop", ...(mode === undefined ? {} : { mode }) },
      assistant.id,
    );
  }
  return { userId: user.id, assistantId: assistant.id };
}

function vaultOf(deps: UiHandlerDeps): MemoryVaultStore {
  if (deps.memoryVault === undefined) throw new Error("memory vault missing");
  return deps.memoryVault;
}

function learned(
  deps: UiHandlerDeps,
  chat: ChatFixture,
  status: readonly MemoryRecord["status"][] = ["accepted", "proposed"],
): readonly MemoryRecord[] {
  const vault = vaultOf(deps);
  const byId = new Map<string, MemoryRecord>();
  for (const scope of conversationMemoryScopes({
    userId: "local-operator" as never,
    workspaceId: chat.projectPath as never,
    projectId: chat.projectPath as never,
    conversationId: chat.chatId as never,
  })) {
    for (const record of vault.listMemoriesByScope(scope, { status, includeExpired: true })) {
      byId.set(String(record.id), record);
    }
  }
  return [...byId.values()];
}

// A forget noted before #4698 carries the ordinary learning admission but no erasure flag.
function writeForgetNotedBeforeErasures(
  deps: UiHandlerDeps,
  chat: ChatFixture,
  text: string,
): string {
  const { userId } = writeTurn(deps, chat, text, false);
  if (deps.store.memoryLearning?.markMessage(userId, { surface: "desktop" }) !== true) {
    throw new Error("expected the forget to be marked");
  }
  return userId;
}

function chatContext(chat: ChatFixture): ConversationMemoryRuntimeContext {
  return {
    userId: LOCAL_CONVERSATION_MEMORY_USER_ID,
    workspaceId: chat.projectPath as WorkspaceId,
    projectId: chat.projectPath as ProjectId,
    conversationId: chat.chatId as ConversationId,
  };
}

function bodies(deps: UiHandlerDeps, chat: ChatFixture): readonly string[] {
  return learned(deps, chat)
    .map((record) => record.body)
    .sort();
}

function queueOrdinaryChats(deps: UiHandlerDeps, count: number): void {
  for (let index = 0; index < count; index += 1) {
    writeTurn(deps, makeChat(deps), "I write in notebooks.");
  }
}

async function interruptAfterErasurePage(deps: UiHandlerDeps, chat: ChatFixture): Promise<void> {
  const runtime = memoryLearningRuntime(deps);
  const store = deps.store.memoryLearning;
  if (store === undefined) throw new Error("memory learning store missing");
  const readErasures = store.listPendingErasures.bind(store);
  const release = deferred<undefined>();
  let foreground: Promise<unknown> | undefined;
  const page = vi.spyOn(store, "listPendingErasures").mockImplementation((chatId, after, limit) => {
    const erasures = readErasures(chatId, after, limit);
    if (chatId === chat.chatId) {
      page.mockRestore();
      // The scheduler processes this real page synchronously. Foreground starts before the next Chat.
      queueMicrotask(() => {
        foreground = runSerializedChatTurn(
          deps,
          chatId,
          new AbortController().signal,
          () => release.promise,
          undefined,
          "test-chat-turn",
        );
      });
    }
    return erasures;
  });
  try {
    await expect(runtime.runPass("inactivity", undefined)).resolves.toBe("cancelled");
    expect(foreground).toBeDefined();
    await expect(runtime.runPass("inactivity", undefined)).resolves.toBeUndefined();
  } finally {
    release.resolve(undefined);
    await foreground;
    page.mockRestore();
  }
}

function memoryRoute(id: string, operation: string, body: object): RouteContext {
  return {
    req: mockRequest({ body: JSON.stringify(body) }),
    res: mockResponse().res,
    params: { id },
    url: new URL(`http://localhost/api/memory/${id}${operation}`),
    correlationId: "memory-correction-test",
  };
}

function replayLearnedTurn(
  deps: UiHandlerDeps,
  chat: ChatFixture,
  turn: ReturnType<typeof writeTurn>,
  content: string,
): ReturnType<typeof learnStoredTurn> {
  return learnStoredTurn(
    deps,
    {
      request: { content, sourceMessageId: turn.userId, memory: { enabled: true } },
      context: {
        userId: "local-operator" as never,
        workspaceId: chat.projectPath as never,
        projectId: chat.projectPath as never,
        conversationId: chat.chatId as never,
      },
      modelId: "gpt-test",
      assistantText: "Noted.",
      surface: "desktop",
      correlationId: turn.assistantId,
      parentCorrelationId: turn.assistantId,
    },
    new AbortController().signal,
  );
}

it("forgets both wordings after correcting a learned fact through the window route", async () => {
  const deps = makeDeps({ evidenceStore: createInMemoryEvidenceStore() });
  const chat = makeChat(deps);
  const original = "I write Atlas in Rust.";
  const turn = writeTurn(deps, chat, original);
  await memoryLearningRuntime(deps).runPass("inactivity", undefined);
  const [first] = learned(deps, chat);
  if (first === undefined) throw new Error("Missing learned fact");
  expect(first.body).toBe(original);
  const correct = API_ROUTES.find(
    ({ method, pattern }) => method === "POST" && pattern === "/api/memory/:id/correct",
  );
  expect(correct).toBeDefined();
  if (correct === undefined) throw new Error("Missing correction route");
  const reply = await correct.handler(
    memoryRoute(first.id, "/correct", {
      body: "I write Atlas in Swift.",
      expectedUpdatedAt: first.updatedAt,
    }),
    deps,
  );
  expect(reply).toMatchObject({ status: 201, body: { correction: { status: "accepted" } } });
  const [latest] = learned(deps, chat);
  if (latest === undefined) throw new Error("Missing corrected fact");
  expect(latest.id).not.toBe(first.id);
  expect(vaultOf(deps).getMemory(first.id)?.status).toBe("superseded");
  expect(
    (await handleDeleteMemory(memoryRoute(latest.id, "", { acknowledged: true }), deps)).body,
  ).toMatchObject({ count: 2 });
  expect(vaultOf(deps).listTombstonesByScope(first.scope)).toHaveLength(2);
  await replayLearnedTurn(deps, chat, turn, original);
  writeTurn(deps, chat, original);
  await memoryLearningRuntime(deps).runPass("inactivity", undefined);
  expect(bodies(deps, chat)).toEqual([]);
});
describe("planLearningTurns", () => {
  const row = (id: string, role: string, position: number): PendingLearningMessage => ({
    id,
    role,
    content: id,
    position: { timestamp: position, rowid: position },
    mark: { surface: "desktop" },
  });

  it("pairs each message with its answers and learns an unanswered last message", () => {
    const plan = planLearningTurns(
      [
        row("s", "system", 1),
        row("u1", "user", 2),
        row("a1", "assistant", 3),
        row("u2", "user", 4),
        row("u3", "user", 5),
        row("a3", "assistant", 6),
        row("u4", "user", 7),
      ],
      false,
    );
    expect(plan.leadingEnd).toEqual({ timestamp: 1, rowid: 1 });
    expect(
      plan.turns.map((turn) => [turn.user.id, turn.assistantText, turn.correlationId]),
    ).toEqual([
      ["u1", "a1", "a1"],
      ["u2", "", "u2"],
      ["u3", "a3", "a3"],
      ["u4", "", "u4"],
    ]);
    expect(plan.turns.at(-1)?.end).toEqual({ timestamp: 7, rowid: 7 });
  });

  it("waits for the next page only for a full page's last turn, never for a whole page", () => {
    const full = planLearningTurns(
      [row("u1", "user", 1), row("a1", "assistant", 2), row("u2", "user", 3)],
      true,
    );
    expect(full.turns.map((turn) => turn.user.id)).toEqual(["u1"]);
    const plan = planLearningTurns([row("u1", "user", 1), row("s1", "system", 2)], true);
    expect(plan.turns.map((turn) => turn.user.id)).toEqual(["u1"]);
  });
});

describe("chat memory learning store", () => {
  it("keeps the position monotonic and drops a deleted Chat with its messages", () => {
    const deps = makeDeps();
    const chat = makeChat(deps);
    const store = deps.store.memoryLearning;
    if (store === undefined) throw new Error("learning store missing");
    const first = writeTurn(deps, chat, "I use Vim.");
    writeTurn(deps, chat, "I live in Hamburg.");
    expect(store.listChatsWithPending(8)).toEqual([chat.chatId]);
    const pending = store.listPending(chat.chatId, 64);
    expect(pending.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(pending[0]?.mark).toEqual({ surface: "desktop" });
    const later = pending[3]?.position;
    const earlier = pending[1]?.position;
    if (later === undefined || earlier === undefined) throw new Error("positions missing");
    store.advance(chat.chatId, later);
    store.advance(chat.chatId, earlier);
    expect(store.readPosition(chat.chatId)).toEqual(later);
    expect(store.listChatsWithPending(8)).toEqual([]);
    expect(store.markMessage("no-such-message", { surface: "voice" })).toBe(false);
    expect(store.markMessage(first.userId, { surface: "voice" })).toBe(true);
    deps.store.deleteChat(chat.chatId);
    expect(store.readPosition(chat.chatId)).toBeUndefined();
    expect(store.listPending(chat.chatId, 64)).toEqual([]);
  });
});

describe("memory learning passes", () => {
  it("does not learn pending turns again after the person switches memory off and back on", async () => {
    const learner = fakeLearner();
    const deps = makeDeps({ modelPortFactory: () => learner.port });
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I write Atlas in Rust.");
    expect(deps.store.memoryLearning?.hasPendingMarkedUser(chat.chatId)).toBe(true);
    deps.store.writeMemoryPersonSetting(false);
    writeTurn(deps, chat, "I use Vim.");
    deps.store.writeMemoryPersonSetting(true);
    writeTurn(deps, chat, "I prefer tables for numbers.");
    await expect(memoryLearningRuntime(deps).runPass("inactivity", undefined)).resolves.toBe(
      "completed",
    );
    expect(learner.calls()).toBe(1);
    expect(bodies(deps, chat)).toEqual(["I prefer tables for numbers."]);
  });

  // #4885: the person's words of a cut turn count; the unfinished text is never read as an answer.
  it("learns the person's words of a cut turn without its unfinished answer", async () => {
    const learner = fakeLearner();
    const sent: string[] = [];
    const deps = makeDeps({
      modelPortFactory: () => ({
        call: (request, signal): Promise<NormalizedResponse> => {
          sent.push(JSON.stringify(request.messages));
          return learner.port.call(request, signal);
        },
      }),
    });
    const chat = makeChat(deps);
    const { userId } = writeTurn(deps, chat, "I write Atlas in Rust.");
    deps.store.updateChatToolTranscript(
      userId,
      {
        kind: "answer-cut",
        cut: { reason: "length", answer: chatTurnEndAnswerFingerprint("Noted.") },
      },
      "cut",
    );
    await memoryLearningRuntime(deps).runPass("inactivity", undefined);
    expect(bodies(deps, chat)).toEqual(["I write Atlas in Rust."]);
    expect(sent.join("")).not.toContain("Noted.");
  });

  it("does not read a grounded answer marked incomplete as an answer (#4885)", async () => {
    const learner = fakeLearner();
    const sent: string[] = [];
    const deps = makeDeps({
      modelPortFactory: () => ({
        call: (request, signal): Promise<NormalizedResponse> => {
          sent.push(JSON.stringify(request.messages));
          return learner.port.call(request, signal);
        },
      }),
    });
    const chat = makeChat(deps);
    const { assistantId } = writeTurn(deps, chat, "I write Atlas in Rust.");
    const marker = { kind: "incomplete-answer", claim: "cut", impactedAtomIds: [], emittedAtMs: 1 };
    const found = deps.store.findMessageById.bind(deps.store);
    vi.spyOn(deps.store, "findMessageById").mockImplementation((id) => {
      const message = found(id);
      return message === undefined || id !== assistantId
        ? message
        : { ...message, groundedAnswer: { uncertainty: [marker] } as never };
    });
    await memoryLearningRuntime(deps).runPass("inactivity", undefined);
    expect(bodies(deps, chat)).toEqual(["I write Atlas in Rust."]);
    expect(sent.join("")).not.toContain("Noted.");
  });

  it("joins only the finished answers of a turn, with no gap for the cut one (#4885)", async () => {
    const learner = fakeLearner();
    const sent: string[] = [];
    const deps = makeDeps({
      modelPortFactory: () => ({
        call: (request, signal): Promise<NormalizedResponse> => {
          sent.push(request.messages.map((message) => message.content).join("\n"));
          return learner.port.call(request, signal);
        },
      }),
    });
    const chat = makeChat(deps);
    const { userId } = writeTurn(deps, chat, "I write Atlas in Rust.");
    for (const [offset, content] of ["Done.", "More."].entries()) {
      const timestamp = clock + 2 + offset;
      const row = { ...NO_RUN, chatId: chat.chatId, role: "assistant" as const, content };
      deps.store.createMessage({ ...row, timestamp });
    }
    const cut = { reason: "length" as const, answer: chatTurnEndAnswerFingerprint("Done.") };
    deps.store.updateChatToolTranscript(userId, { kind: "answer-cut", cut }, "cut");
    await memoryLearningRuntime(deps).runPass("inactivity", undefined);
    expect(sent.join("")).toContain("Noted.\n\nMore.");
  });

  it("uses up the record of an earlier version with the answer that holds it (#4885)", async () => {
    const learner = fakeLearner();
    const sent: string[] = [];
    const deps = makeDeps({
      modelPortFactory: () => ({
        call: (request, signal): Promise<NormalizedResponse> => {
          sent.push(request.messages.map((message) => message.content).join("\n"));
          return learner.port.call(request, signal);
        },
      }),
    });
    const chat = makeChat(deps);
    const { userId, assistantId } = writeTurn(deps, chat, "I write Atlas in Rust.");
    const row = { ...NO_RUN, chatId: chat.chatId, role: "assistant" as const, content: "Half" };
    deps.store.createMessage({ ...row, timestamp: clock + 2 });
    const cut = { reason: "length" as const, answer: chatTurnEndAnswerFingerprint("Half") };
    deps.store.updateChatToolTranscript(userId, { kind: "answer-cut", cut }, "cut");
    const found = deps.store.findMessageById.bind(deps.store);
    vi.spyOn(deps.store, "findMessageById").mockImplementation((id) => {
      const message = found(id);
      return message === undefined || id !== assistantId
        ? message
        : { ...message, responseVersions: [{ content: "Half" } as never] };
    });
    await memoryLearningRuntime(deps).runPass("inactivity", undefined);
    expect(sent.join("")).toContain("Noted.\n\nHalf");
  });

  it("finds the record of a question that lies before the pending rows (#4885)", async () => {
    const learner = fakeLearner();
    const sent: string[] = [];
    const deps = makeDeps({
      modelPortFactory: () => ({
        call: (request, signal): Promise<NormalizedResponse> => {
          sent.push(request.messages.map((message) => message.content).join("\n"));
          return learner.port.call(request, signal);
        },
      }),
    });
    const chat = makeChat(deps);
    // Two turns overlap: the first question is asked before memory was on, and its cut answer
    // arrives after the second question, so the pending rows start behind the record.
    const row = { ...NO_RUN, chatId: chat.chatId };
    const first = deps.store.createMessage({
      ...row,
      role: "user",
      content: "a",
      timestamp: clock,
    });
    writeTurn(deps, chat, "I live in Hamburg.");
    deps.store.createMessage({ ...row, role: "assistant", content: "Half", timestamp: clock });
    const cut = { reason: "length" as const, answer: chatTurnEndAnswerFingerprint("Half") };
    deps.store.updateChatToolTranscript(first.id, { kind: "answer-cut", cut }, "cut");
    const learning = deps.store.memoryLearning;
    const position = learning?.listPending(chat.chatId, 1)[0]?.position;
    if (learning === undefined || position === undefined) throw new Error("nothing pending");
    // An earlier pass stopped right after the first question.
    learning.advance(chat.chatId, position);
    await memoryLearningRuntime(deps).runPass("inactivity", undefined);
    expect(sent.join("")).toContain("Noted.");
    expect(sent.join("")).not.toContain("Half");
  });

  it("learns nothing while the person has never decided", async () => {
    const learner = fakeLearner();
    const deps = makeDeps({ modelPortFactory: () => learner.port });
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I write Atlas in Rust.");
    expect(deps.store.memoryLearning?.hasPendingMarkedUser(chat.chatId)).toBe(true);
    stateMemoryDecision(deps.store, "undecided");
    await memoryLearningRuntime(deps).runPass("inactivity", undefined);
    expect(learner.calls()).toBe(0);
    expect(bodies(deps, chat)).toEqual([]);
  });

  // An unreadable setting is a fault, not the person's decision: nothing is learned while it lasts,
  // and nothing waiting is given up because of it.
  it("keeps pending learning while the person's memory setting cannot be read", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const learner = fakeLearner();
    const deps = makeDeps({ modelPortFactory: () => learner.port });
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I write Atlas in Rust.");
    const learning = deps.store.memoryLearning;
    if (learning === undefined) throw new Error("memory learning store missing");
    const suppress = vi.spyOn(learning, "suppressPendingLearning");
    const unreadable = vi.spyOn(deps.store, "readMemoryPersonSetting").mockImplementation(() => {
      throw new Error("The settings database is busy.");
    });
    const runtime = memoryLearningRuntime(deps);
    runtime.start();
    expect(suppress).not.toHaveBeenCalled();
    writeTurn(deps, chat, "I live in Hamburg.");
    await expect(runtime.runPass("inactivity", undefined)).resolves.toBe("unavailable");
    expect(learner.calls()).toBe(0);
    expect(learning.hasPendingMarkedUser(chat.chatId)).toBe(true);

    unreadable.mockRestore();
    await expect(runtime.runPass("inactivity", undefined)).resolves.toBe("completed");
    // Both waiting turns are read in one learner call (#4844).
    expect(learner.calls()).toBe(1);
    expect(bodies(deps, chat)).toEqual(["I live in Hamburg.", "I write Atlas in Rust."]);
  });

  // A mistyped operator value is nobody's decision either, but memory is shown as off while it
  // lasts: what waited before it is kept, and a turn written under it is never learned.
  it("keeps waiting learning and notes nothing new under an invalid operator value", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const learner = fakeLearner();
    const deps = makeDeps({ modelPortFactory: () => learner.port });
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I write Atlas in Rust.");
    const invalid: UiHandlerDeps = { ...deps, memoryOperatorSwitch: "invalid" };
    const runtime = memoryLearningRuntime(invalid);
    runtime.start();
    writeTurn(invalid, chat, "I live in Hamburg.");
    const learning = invalid.store.memoryLearning;
    if (learning === undefined) throw new Error("memory learning store missing");
    const pending = vi.spyOn(learning, "listPending");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pending).toHaveBeenCalledOnce();
    expect(learning.hasPendingMarkedUser(chat.chatId)).toBe(true);
    expect(learner.calls()).toBe(0);

    const other = makeChat(invalid);
    runtime.noteChatOpened(chat.chatId, undefined);
    runtime.noteChatOpened(other.chatId, undefined);
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
    expect(pending).toHaveBeenCalledOnce();

    memoryLearningRuntime(deps);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(bodies(deps, chat)).toEqual(["I write Atlas in Rust."]);
  });

  it.each(["ready", "needs-retry"] as const)(
    "replays an admitted Forget beyond an earlier parked turn with audit %s",
    async (auditState) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const audit = toggleableErasureAudit();
      const learner = fakeLearner();
      const deps = makeDeps({
        evidenceStore: audit.evidenceStore,
        modelPortFactory: () => learner.port,
      });
      const chat = makeChat(deps);
      writeTurn(deps, chat, "I use Vim.");
      const runtime = memoryLearningRuntime(deps);
      await expect(runtime.runPass("inactivity", undefined)).resolves.toBe("completed");
      expect(bodies(deps, chat)).toEqual(["I use Vim."]);

      const store = deps.store.memoryLearning;
      if (store === undefined) throw new Error("memory learning store missing");
      const learnedPosition = store.readPosition(chat.chatId);
      writeTurn(deps, chat, "I drink tea.");
      writeTurn(deps, chat, "I use Vim.");
      const invalid = { ...deps, memoryOperatorSwitch: "invalid" } as const;
      memoryLearningRuntime(invalid);
      await expect(runtime.runPass("inactivity", undefined)).resolves.toBe("operator-parked");

      audit.allow(auditState === "ready");
      const forgotten = writeTurn(invalid, chat, "Forget that I use Vim.");
      await vi.advanceTimersByTimeAsync(15_000);
      if (auditState === "needs-retry") {
        expect(bodies(deps, chat)).toEqual(["I use Vim."]);
        expect(store.readPosition(chat.chatId)).toEqual(learnedPosition);
        audit.allow(true);
        await vi.advanceTimersByTimeAsync(60_000);
      }
      expect(bodies(deps, chat)).toEqual([]);
      expect(store.readPosition(chat.chatId)).toEqual(learnedPosition);
      if (learnedPosition === undefined)
        throw new Error("expected the previously learned position");
      expect(
        store.listPendingErasures(chat.chatId, learnedPosition, 5).map(({ id }) => id),
      ).toEqual([forgotten.userId]);
      expect(store.hasPendingMarkedUser(chat.chatId)).toBe(true);
      expect(learner.calls()).toBe(1);

      const pending = vi.spyOn(store, "listPendingErasures");
      await vi.advanceTimersByTimeAsync(120_000);
      expect(pending).not.toHaveBeenCalled();
      memoryLearningRuntime(deps);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(bodies(deps, chat)).toEqual(["I drink tea."]);
    },
  );

  it.each([100, 104])(
    "applies the exact pending legacy Forget from v%s while ordinary learning stays parked",
    async (version) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const path = join(tempDir("keiko-learning-legacy-"), "ui.db");
      const audit = toggleableErasureAudit();
      const learner = fakeLearner();
      const deps = makeDeps({
        store: withMemoryAllowed(createNodeUiStore(path)),
        evidenceStore: audit.evidenceStore,
        modelPortFactory: () => learner.port,
      });
      const chat = makeChat(deps);
      writeTurn(deps, chat, "I use Vim.");
      writeTurn(deps, chat, "I use Emacs.");
      writeForgetNotedBeforeErasures(deps, chat, "Forget that I use tmux.");
      await memoryLearningRuntime(deps).runPass("inactivity", undefined);
      expect(bodies(deps, chat)).toEqual(["I use Emacs.", "I use Vim."]);
      const position = deps.store.memoryLearning?.readPosition(chat.chatId);
      if (position === undefined) throw new Error("expected the earlier durable position");
      writeTurn(deps, chat, "I drink tea.");
      writeTurn(deps, chat, "I use Vim.");
      const erasure = writeForgetNotedBeforeErasures(deps, chat, "Forget that I use Vim.");
      writeTurn(deps, chat, "Forget that I use Emacs.", false);
      const legacy = deps.store.memoryLearning;
      if (legacy === undefined) throw new Error("missing legacy learning store");
      if (version === 104) {
        expect(
          legacy.markMessage(erasure, { surface: "desktop" }, { learning: false, erasure: false }),
        ).toBe(true);
      }
      const pendingBefore = legacy.listPending(chat.chatId, 8);
      disposeMemoryLearningRuntime(deps);
      deps.store.close();

      const historical = new DatabaseSync(path);
      try {
        rewindSchemaFixture(historical, version);
      } finally {
        historical.close();
      }

      const reopened = createNodeUiStore(path);
      stores.push(reopened);
      try {
        const parked = { ...deps, store: reopened, memoryOperatorSwitch: "invalid" } as const;
        const learning = reopened.memoryLearning;
        if (learning === undefined) throw new Error("missing migrated learning store");
        expect(learning.listPending(chat.chatId, 8)).toEqual(pendingBefore);
        const pending = vi.spyOn(learning, "listPending");
        audit.allow(false);
        memoryLearningRuntime(parked).start();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(bodies(parked, chat)).toEqual(["I use Emacs.", "I use Vim."]);
        expect(learning.readPosition(chat.chatId)).toEqual(position);
        audit.allow(true);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(bodies(parked, chat)).toEqual(["I use Emacs."]);
        const erasures = learning.listPendingErasures(chat.chatId, { timestamp: 0, rowid: 0 }, 8);
        expect(erasures.map(({ id }) => id)).toEqual([erasure]);
        expect(pending).toHaveBeenCalledOnce();
        expect(learning.readPosition(chat.chatId)).toEqual(position);
        expect(learning.hasPendingMarkedUser(chat.chatId)).toBe(true);
        // Only the first pass asked the learner, once for both of its turns (#4844).
        expect(learner.calls()).toBe(1);

        const ordinaryReads = pending.mock.calls.length;
        await vi.advanceTimersByTimeAsync(120_000);
        expect(pending).toHaveBeenCalledTimes(ordinaryReads);
        memoryLearningRuntime({ ...deps, store: reopened });
        await vi.advanceTimersByTimeAsync(15_000);
        expect(bodies(parked, chat)).toEqual(["I drink tea.", "I use Emacs."]);
      } finally {
        disposeMemoryLearningRuntime({ store: reopened });
        reopened.close();
      }
    },
  );

  it("continues a full erasure page without holding a sibling Chat or advancing ordinary learning", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const learner = fakeLearner();
    const deps = makeDeps({ modelPortFactory: () => learner.port });
    const first = makeChat(deps);
    const second = makeChat(deps);
    writeTurn(deps, first, "I use Vim.");
    writeTurn(deps, second, "I use Emacs.");
    const runtime = memoryLearningRuntime(deps);
    await runtime.runPass("inactivity", undefined);
    expect(bodies(deps, first)).toEqual(["I use Emacs.", "I use Vim."]);
    const store = deps.store.memoryLearning;
    if (store === undefined) throw new Error("memory learning store missing");
    const firstPosition = store.readPosition(first.chatId);
    const secondPosition = store.readPosition(second.chatId);

    writeTurn(deps, first, "I drink tea.");
    writeTurn(deps, second, "I drink coffee.");
    const invalid = { ...deps, memoryOperatorSwitch: "invalid" } as const;
    memoryLearningRuntime(invalid);
    await expect(runtime.runPass("inactivity", undefined)).resolves.toBe("operator-parked");

    for (let index = 0; index < 20; index += 1) {
      writeTurn(invalid, first, `Forget that I use tool number ${String(index)}.`);
    }
    writeTurn(invalid, first, "Forget that I use Vim.");
    writeTurn(invalid, second, "Forget that I use Emacs.");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(bodies(deps, first)).toEqual(["I use Vim."]);
    await vi.advanceTimersByTimeAsync(1_000);
    const replay = sink.events.filter((event) => event.op === "memory.learn.pass.settled").at(-1);
    expect(replay?.extra).toMatchObject({ backlogTurnCount: 22 });
    expect(bodies(deps, first)).toEqual([]);
    expect(store.readPosition(first.chatId)).toEqual(firstPosition);
    expect(store.readPosition(second.chatId)).toEqual(secondPosition);
    expect(learner.calls()).toBe(2);
  });

  it.each([
    { name: "the interrupted first page", earlier: 0, between: 0 },
    { name: "a later page after the interruption", earlier: 0, between: 8 },
    { name: "the interrupted later page", earlier: 8, between: 0 },
  ])(
    "finishes unvisited erasures on $name after foreground Chat work",
    async ({ earlier, between }) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const learner = fakeLearner();
      const deps = makeDeps({
        store: withMemoryAllowed(
          createNodeUiStore(join(tempDir("keiko-learning-interrupted-tour-"), "ui.db")),
        ),
        modelPortFactory: () => learner.port,
      });
      try {
        const first = makeChat(deps);
        const sibling = makeChat(deps);
        writeTurn(deps, first, "I use Vim.");
        writeTurn(deps, sibling, "I use Emacs.");
        const runtime = memoryLearningRuntime(deps);
        await expect(runtime.runPass("inactivity", undefined)).resolves.toBe("completed");
        expect(bodies(deps, first)).toEqual(["I use Emacs.", "I use Vim."]);
        const positions = (): readonly (MemoryLearningPosition | undefined)[] =>
          [first, sibling].map((chat) => deps.store.memoryLearning?.readPosition(chat.chatId));
        const learnedPositions = positions();

        queueOrdinaryChats(deps, earlier);
        writeTurn(deps, first, "I drink tea.");
        queueOrdinaryChats(deps, between);
        writeTurn(deps, sibling, "I drink coffee.");
        const invalid = { ...deps, memoryOperatorSwitch: "invalid" } as const;
        memoryLearningRuntime(invalid);
        for (let index = 0; index < 20; index += 1) {
          writeTurn(invalid, first, `Forget that I use tool number ${String(index)}.`);
        }
        writeTurn(invalid, first, "Forget that I use Vim.");
        writeTurn(invalid, sibling, "Forget that I use Emacs.");
        if (earlier > 0)
          await expect(runtime.runPass("inactivity", undefined)).resolves.toBe("operator-parked");

        await interruptAfterErasurePage(invalid, first);
        expect(bodies(deps, first)).toEqual(["I use Emacs.", "I use Vim."]);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(positions()).toEqual(learnedPositions);
        expect(learner.calls()).toBe(2);
        expect(bodies(deps, first)).toEqual([]);
        await expect(runtime.runPass("inactivity", undefined)).resolves.toBeUndefined();
      } finally {
        disposeMemoryLearningRuntime(deps);
        deps.store.close();
      }
    },
  );

  it("starts waiting ordinary work on a valid rebind during an invalid pass", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const learner = fakeLearner();
    const deps = makeDeps({ modelPortFactory: () => learner.port });
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I drink tea.");
    disposeMemoryLearningRuntime(deps);

    const runtime = memoryLearningRuntime({ ...deps, memoryOperatorSwitch: "invalid" });
    const retiring = runtime.runPass("inactivity", undefined);
    memoryLearningRuntime(deps);
    await expect(retiring).resolves.toBe("operator-parked");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(bodies(deps, chat)).toEqual(["I drink tea."]);
  });

  it("learns nothing at message time and the stated fact after the pause", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const learner = fakeLearner();
    const deps = makeDeps({ modelPortFactory: () => learner.port });
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I write Atlas in Rust.");
    expect(learner.calls()).toBe(0);
    expect(bodies(deps, chat)).toEqual([]);
    await vi.advanceTimersByTimeAsync(14_000);
    expect(learner.calls()).toBe(0);
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.waitFor(() => {
      expect(bodies(deps, chat)).toEqual(["I write Atlas in Rust."]);
    });
    expect(learner.calls()).toBe(1);
    expect(deps.store.memoryLearning?.listChatsWithPending(8)).toEqual([]);
  });

  it("learns what was said in one Chat when the person opens another", async () => {
    const deps = makeDeps({ env: { KEIKO_MEMORY_LEARNING_IDLE_MS: "3600000" } });
    const first = makeChat(deps);
    const runtime = memoryLearningRuntime(deps);
    runtime.noteChatOpened(first.chatId, undefined);
    writeTurn(deps, first, "I prefer tables for numbers.");
    runtime.noteChatOpened(first.chatId, undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(bodies(deps, first)).toEqual([]);
    runtime.noteChatOpened("another-chat", undefined);
    // A Chat change waits a second, so a quick switch back and forth starts no pass.
    await vi.waitFor(
      () => {
        expect(bodies(deps, first)).toEqual(["I prefer tables for numbers."]);
      },
      { timeout: 5_000 },
    );
  });

  it("never learns a turn written with memory off, even after memory is switched on", async () => {
    const learner = fakeLearner();
    const deps = makeDeps({ modelPortFactory: () => learner.port });
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I live in Hamburg.", false);
    writeTurn(deps, chat, "I use Vim.");
    await expect(memoryLearningRuntime(deps).runPass("inactivity", undefined)).resolves.toBe(
      "completed",
    );
    expect(bodies(deps, chat)).toEqual(["I use Vim."]);
    expect(learner.calls()).toBe(1);
    // A later pass does not return to the unmarked turn.
    writeTurn(deps, chat, "I drink tea.");
    await memoryLearningRuntime(deps).runPass("inactivity", undefined);
    expect(bodies(deps, chat)).toEqual(["I drink tea.", "I use Vim."]);
  });

  it("does not read through a memory-off turn when resolving a later pronoun", async () => {
    const earlier = "Ich habe eine neue Regel für meine Berichte.";
    const memoryOff = "Meine Berichte sind für das Review der Orion-Migration.";
    const evidence = "Sie beginnen immer mit einer Zusammenfassung";
    const body = "Meine Berichte beginnen immer mit einer Zusammenfassung";
    const prompts: string[] = [];
    const model: ModelPort = {
      call(request): Promise<NormalizedResponse> {
        const prompt = request.messages.at(-1)?.content;
        const text = typeof prompt === "string" ? prompt : "";
        prompts.push(text);
        const items = text.includes(`${USER_SAID}${evidence}.\n`)
          ? [{ body, evidence, about: "self", type: "procedural", relation: "new", related: null }]
          : [];
        return Promise.resolve(response(request.modelId, JSON.stringify({ items })));
      },
    };
    const deps = makeDeps({ modelPortFactory: () => model });
    const chat = makeChat(deps);
    const runtime = memoryLearningRuntime(deps);
    writeTurn(deps, chat, earlier);
    writeTurn(deps, chat, memoryOff, false);
    expect(await runtime.runPass("inactivity", undefined)).toBe("completed");
    writeTurn(deps, chat, `${evidence}.`);
    expect(await runtime.runPass("inactivity", undefined)).toBe("completed");

    expect(prompts).toHaveLength(2);
    // The prompt holds the turn and nothing before it: no known fact, no previous message.
    expect(prompts.at(-1)).toMatch(
      new RegExp(`^Turn 1[^\\n]*\\n${USER_SAID}${evidence}\\.\\n`, "u"),
    );
    expect(prompts.at(-1)).not.toContain("Orion");
    // The model's statement resolves "Sie" from the previous memory-on message only; nothing of the
    // memory-off turn reaches it.
    expect(bodies(deps, chat)).toEqual([body]);
    expect(JSON.stringify(bodies(deps, chat))).not.toContain("Orion");
  });

  it("cancels a running pass for new Chat work and aborts the provider request", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const signals: AbortSignal[] = [];
    const slow: ModelPort = {
      call(_request, signal): Promise<NormalizedResponse> {
        signals.push(signal);
        return new Promise<NormalizedResponse>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        });
      },
    };
    const deps = makeDeps({ modelPortFactory: () => slow });
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I write Atlas in Rust.");
    const pass = memoryLearningRuntime(deps).runPass("inactivity", undefined);
    await vi.waitFor(() => {
      expect(signals).toHaveLength(1);
    });
    const startedAt = performance.now();
    const turn = runSerializedChatTurn(
      deps,
      chat.chatId,
      new AbortController().signal,
      () => "ok",
      undefined,
      "test-chat-turn",
    );
    expect(signals[0]?.aborted).toBe(true);
    await expect(pass).resolves.toBe("cancelled");
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    await expect(turn).resolves.toBe("ok");
    // Nothing was learned and the turn is still pending for the next pass.
    expect(bodies(deps, chat)).toEqual([]);
    expect(deps.store.memoryLearning?.listChatsWithPending(8)).toEqual([chat.chatId]);
    const settled = sink.events.find((event) => event.op === "memory.learn.pass.settled");
    expect(settled?.extra).toMatchObject({ outcome: "cancelled", pendingChatCount: 1 });
    expect(settled?.extra?.cancelLatencyMs).toEqual(expect.any(Number));
  });

  it("cancels an in-flight learning embedding and learns the turn on the next pass", async () => {
    const requested = deferred<OpenAIEmbeddingRequest>();
    const pending = deferred<OpenAIEmbeddingOutcome>();
    const modelId = "text-embedding-3-large";
    const embedding = { ok: true, value: { vector: Float32Array.from([1, 0]), modelId } } as const;
    let firstRequest = true;
    const deps = makeDeps({
      config: {
        providers: [
          {
            modelId,
            baseUrl: "https://gateway.example.test/v1",
            apiKey: "fixture",
            timeoutMs: 1000,
            maxRetries: 0,
            retryBaseDelayMs: 100,
          },
        ],
        circuitBreaker: { failureThreshold: 3, cooldownMs: 1_000, halfOpenProbes: 1 },
      },
      localKnowledgeEmbeddingRequest: (request) => {
        if (!firstRequest) return Promise.resolve(embedding);
        firstRequest = false;
        requested.resolve(request);
        return pending.promise;
      },
    });
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I use Vim.");
    const runtime = memoryLearningRuntime(deps);
    const pass = runtime.runPass("inactivity", undefined);
    const request = await requested.promise;
    const foreground = runSerializedChatTurn(
      deps,
      chat.chatId,
      new AbortController().signal,
      () => "ok",
      undefined,
      "test-chat-turn",
    );
    // Even a provider that returns a late success after cancellation must not write.
    pending.resolve(embedding);
    await expect(foreground).resolves.toBe("ok");
    await expect(pass).resolves.toBe("cancelled");
    expect(request.signal?.aborted).toBe(true);
    expect(bodies(deps, chat)).toEqual([]);
    expect(deps.store.memoryLearning?.listChatsWithPending(8)).toEqual([chat.chatId]);

    await expect(runtime.runPass("inactivity", undefined)).resolves.toBe("completed");
    expect(bodies(deps, chat)).toEqual(["I use Vim."]);
    expect(deps.store.memoryLearning?.listChatsWithPending(8)).toEqual([]);
  });

  // #4844: a pass reads a Chat's waiting turns in learner calls of up to MAX_WINDOW_TURNS turns.
  function promptLearner(answer: (prompt: string) => string = salienceAnswer): {
    readonly port: ModelPort;
    readonly prompts: string[];
  } {
    const prompts: string[] = [];
    return {
      prompts,
      port: {
        call(request): Promise<NormalizedResponse> {
          const user = request.messages.at(-1)?.content;
          const prompt = typeof user === "string" ? user : "";
          prompts.push(prompt);
          return Promise.resolve(response(request.modelId, answer(prompt)));
        },
      },
    };
  }

  it.each([false, true])(
    "batches alternating projects within each Chat (private first turn: %s)",
    async (privateFirst) => {
      const learner = promptLearner();
      const deps = makeDeps({ modelPortFactory: () => learner.port });
      const first = makeChat(deps);
      const second = makeChat(deps);
      writeTurn(deps, first, "I write Atlas in Rust.");
      if (privateFirst) writeTurn(deps, second, "I live in Hamburg.", false);
      writeTurn(deps, second, "I live in Berlin.");
      writeTurn(deps, first, "I use Vim.");
      writeTurn(deps, second, "I drink green tea.");
      await expect(memoryLearningRuntime(deps).runPass("inactivity", undefined)).resolves.toBe(
        "completed",
      );
      const prompts = learner.prompts.map((prompt) => windowTurns(prompt).map(({ said }) => said));
      expect(prompts).toHaveLength(2);
      expect(prompts).toContainEqual(["I write Atlas in Rust.", "I use Vim."]);
      expect(prompts).toContainEqual(["I live in Berlin.", "I drink green tea."]);
    },
  );

  it("learns the waiting turns of a Chat in one learner call and logs the call count", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const learner = promptLearner();
    const deps = makeDeps({ modelPortFactory: () => learner.port });
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I write Atlas in Rust.");
    writeTurn(deps, chat, "I live in Berlin.");
    writeTurn(deps, chat, "I use Vim.");
    await expect(memoryLearningRuntime(deps).runPass("inactivity", undefined)).resolves.toBe(
      "completed",
    );
    expect(learner.prompts).toHaveLength(1);
    expect(learner.prompts[0]).toMatch(/Turn 1[^\n]*\nUser said:\nI write Atlas[\s\S]*Turn 3/u);
    expect(bodies(deps, chat)).toEqual([
      "I live in Berlin.",
      "I use Vim.",
      "I write Atlas in Rust.",
    ]);
    const settled = sink.events.find((event) => event.op === "memory.learn.pass.settled");
    expect(settled?.extra).toMatchObject({ learnedTurnCount: 3, learnerCallCount: 1 });
  });

  it("reads at most eight turns in one learner call", async () => {
    const learner = promptLearner();
    const deps = makeDeps({ modelPortFactory: () => learner.port });
    const chat = makeChat(deps);
    const said = [
      "I write Atlas in Rust.",
      "I live in Berlin.",
      "I use Vim.",
      "I drink green tea.",
      "I play chess on Sundays.",
      "I ride a red bike.",
      "I read crime novels.",
      "I swim every morning.",
      "I keep two cats.",
    ];
    for (const text of said) writeTurn(deps, chat, text);
    await memoryLearningRuntime(deps).runPass("inactivity", undefined);
    expect(learner.prompts.map((prompt) => (prompt.match(/^Turn \d+/gmu) ?? []).length)).toEqual([
      8, 1,
    ]);
    expect(learned(deps, chat)).toHaveLength(9);
  });

  it.each(["deleted", "disabled", "re-enabled"] as const)(
    "rechecks the source between turns of one answer when %s",
    async (change) => {
      const learner = promptLearner();
      const deps = makeDeps({ modelPortFactory: () => learner.port });
      const chat = makeChat(deps);
      writeTurn(deps, chat, "I use Vim.");
      writeTurn(deps, chat, "I live in Berlin.");
      const store = deps.store.memoryLearning;
      if (store === undefined) throw new Error("learning store missing");
      const advance = store.advance.bind(store);
      vi.spyOn(store, "advance").mockImplementationOnce((id, position) => {
        advance(id, position);
        if (change === "deleted") deps.store.deleteChat(id);
        else {
          deps.store.writeMemoryPersonSetting(false);
          if (change === "re-enabled") deps.store.writeMemoryPersonSetting(true);
        }
      });
      await memoryLearningRuntime(deps).runPass("inactivity", undefined);
      expect(windowTurns(learner.prompts[0] ?? "")).toHaveLength(2);
      expect(bodies(deps, chat)).toEqual(["I use Vim."]);
      if (change === "deleted") expect(store.readPosition(chat.chatId)).toBeUndefined();
      else expect(store.listChatsWithPending(1)).toEqual([]);
    },
  );

  it("discards the open answer when its Chat disappears during the learner call", async () => {
    const learner = promptLearner((prompt) => {
      deps.store.deleteChat(chat.chatId);
      return salienceAnswer(prompt);
    });
    const deps = makeDeps({ modelPortFactory: () => learner.port });
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I use Vim.");
    writeTurn(deps, chat, "I live in Berlin.");
    await memoryLearningRuntime(deps).runPass("inactivity", undefined);
    expect(learner.prompts).toHaveLength(1);
    expect(bodies(deps, chat)).toEqual([]);
    expect(deps.store.memoryLearning?.readPosition(chat.chatId)).toBeUndefined();
  });

  it("settles an independent window fact after a confirmation disappears", async () => {
    const deps = makeDeps();
    const chat = makeChat(deps);
    const runtime = memoryLearningRuntime(deps);
    writeTurn(deps, chat, "I use Vim.");
    await runtime.runPass("inactivity", undefined);
    const vault = vaultOf(deps);
    const confirm = vi.spyOn(vault, "recordLearnedConfirmation").mockImplementationOnce(() => {
      throw new MemoryStorageError("not-found", "target disappeared");
    });
    writeTurn(deps, chat, "I use Vim. I live in Berlin.");
    await expect(runtime.runPass("inactivity", undefined)).resolves.toBe("completed");
    expect(confirm).toHaveBeenCalledOnce();
    expect(bodies(deps, chat)).toEqual(["I live in Berlin.", "I use Vim."]);
  });

  it("preserves a fact edited while the window answer was in flight", async () => {
    const deps = makeDeps();
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I write Atlas in Rust.");
    await memoryLearningRuntime(deps).runPass("inactivity", undefined);
    const [original] = learned(deps, chat);
    if (original === undefined) throw new Error("expected the original fact");
    const edit = "I write Atlas in Kotlin.";
    const learner = promptLearner((prompt): string => {
      vaultOf(deps).updateMemory(original.id, { body: edit }, original.updatedAt + 1);
      return salienceAnswer(prompt);
    });
    const changed = { ...deps, modelPortFactory: (): typeof learner.port => learner.port };
    writeTurn(changed, chat, "I write Atlas in Swift.");
    writeTurn(changed, chat, "I live in Berlin.");
    await memoryLearningRuntime(changed).runPass("inactivity", undefined);
    expect(learner.prompts[0]).toContain(original.body);
    expect(vaultOf(deps).getMemory(original.id)).toMatchObject({ status: "accepted", body: edit });
    expect(bodies(deps, chat)).toContain("I live in Berlin.");
  });

  it("follows the same numbered fact through consecutive updates in one window", async () => {
    const learner = promptLearner();
    const deps = makeDeps({ modelPortFactory: () => learner.port });
    const chat = makeChat(deps);
    const runtime = memoryLearningRuntime(deps);
    writeTurn(deps, chat, "I write Atlas in Rust.");
    await runtime.runPass("inactivity", undefined);
    writeTurn(deps, chat, "I write Atlas in Swift.");
    writeTurn(deps, chat, "I write Atlas in Kotlin.");
    await runtime.runPass("inactivity", undefined);
    expect(learner.prompts).toHaveLength(2);
    expect(bodies(deps, chat)).toEqual(["I write Atlas in Kotlin."]);
    expect(learned(deps, chat, ["superseded"])).toHaveLength(2);
  });

  it("uses the committed revision for a new fact referenced by an earlier item", async () => {
    const deps = makeDeps();
    const chat = makeChat(deps);
    const store = deps.store.memoryLearning;
    if (store === undefined) throw new Error("learning store missing");
    const advance = store.advance.bind(store);
    const edit = "I write Atlas in Kotlin.";
    vi.spyOn(store, "advance").mockImplementationOnce((id, position) => {
      advance(id, position);
      const [fact] = learned(deps, chat);
      if (fact === undefined) throw new Error("expected first fact");
      vaultOf(deps).updateMemory(fact.id, { body: edit }, fact.updatedAt + 1);
    });
    writeTurn(deps, chat, "I write Atlas in Rust.");
    writeTurn(deps, chat, "I write Atlas in Swift.");
    await memoryLearningRuntime(deps).runPass("inactivity", undefined);
    expect(bodies(deps, chat)).toContain(edit);
  });

  it("never sends a memory-off turn or one the secret floor keeps back in a window", async () => {
    const learner = promptLearner();
    const deps = makeDeps({ modelPortFactory: () => learner.port });
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I write Atlas in Rust.");
    writeTurn(deps, chat, "I keep the staging login as password=FAKE-TEST-PLACEHOLDER-VALUE.");
    writeTurn(deps, chat, "I live in Berlin.");
    writeTurn(deps, chat, "I moved here from Orion City.", false);
    writeTurn(deps, chat, "I use Vim.");
    await expect(memoryLearningRuntime(deps).runPass("inactivity", undefined)).resolves.toBe(
      "completed",
    );
    const sent = learner.prompts.join("\n");
    expect(sent).not.toContain("FAKE-TEST-PLACEHOLDER-VALUE");
    expect(sent).not.toContain("Orion");
    expect(learner.prompts).toHaveLength(3);
    expect(bodies(deps, chat)).toEqual([
      "I live in Berlin.",
      "I use Vim.",
      "I write Atlas in Rust.",
    ]);
    expect(deps.store.memoryLearning?.listChatsWithPending(8)).toEqual([]);
  });

  it("keeps a window's turns pending when the answer holds no item list, then lets go", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const learner = promptLearner(() => "I could not read that.");
    const deps = makeDeps({ modelPortFactory: () => learner.port });
    const chat = makeChat(deps);
    const first = writeTurn(deps, chat, "I write Atlas in Rust.");
    writeTurn(deps, chat, "I use Vim.");
    const runtime = memoryLearningRuntime(deps);
    await expect(runtime.runPass("inactivity", undefined)).resolves.toBe("unavailable");
    expect(bodies(deps, chat)).toEqual([]);
    expect(deps.store.memoryLearning?.listChatsWithPending(8)).toEqual([chat.chatId]);
    await runtime.runPass("inactivity", undefined);
    // The third failed answer gives up on the turn that opened the window, never silently on
    // all: the next turn is asked on its own and stays pending when that answer fails too.
    await expect(runtime.runPass("inactivity", undefined)).resolves.toBe("unavailable");
    expect(learner.prompts).toHaveLength(4);
    // Atlas may still be shown as the earlier context, never as a turn to learn from.
    expect(windowTurns(learner.prompts.at(-1) ?? "").map((turn) => turn.said)).toEqual([
      "I use Vim.",
    ]);
    expect(deps.store.memoryLearning?.listChatsWithPending(8)).toEqual([chat.chatId]);
    const dropped = sink.events.filter((event) => event.op === "memory.learn.turn.abandoned");
    expect(dropped).toHaveLength(1);
    const line = dropped[0];
    if (line === undefined) throw new Error("expected an exhausted turn");
    const passes = sink.events.filter((event) => event.op === "memory.learn.pass.started");
    expect(line.correlationId).toBe(first.assistantId);
    expect(line.parentCorrelationId).toBe(passes.at(-1)?.correlationId);
    expect(JSON.stringify(line)).not.toContain("Atlas");
    expect(
      expectActivityLogProof("memory.learn.turn.abandoned.line", formatActivityLogProofLine(line)),
    ).toMatchObject({ attemptCount: 3 });
  });

  it("settles a numbered sibling once when another item omits its turn", async () => {
    const learner = promptLearner((prompt) => {
      const answer = JSON.parse(salienceAnswer(prompt)) as { items: Record<string, unknown>[] };
      const second = answer.items[1];
      if (second === undefined) throw new Error("Missing sibling in the learner fixture");
      delete second["turn"];
      return JSON.stringify(answer);
    });
    const deps = makeDeps({ modelPortFactory: () => learner.port });
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I write Atlas in Rust.");
    writeTurn(deps, chat, "I use Vim.");
    const runtime = memoryLearningRuntime(deps);
    await expect(runtime.runPass("inactivity", undefined)).resolves.toBe("completed");
    await runtime.runPass("inactivity", undefined);
    expect(learner.prompts).toHaveLength(1);
    expect(windowTurns(learner.prompts[0] ?? "")).toHaveLength(2);
    expect(bodies(deps, chat)).toEqual(["I write Atlas in Rust."]);
    expect(deps.store.memoryLearning?.listChatsWithPending(8)).toEqual([]);
  });

  it("keeps a window's turns pending when no item of the answer names one of its turns", async () => {
    // Turns counted from 0, or not named at all: nothing can be told about any turn.
    const learner = promptLearner(() =>
      JSON.stringify({
        items: [{ turn: 0, body: "Writes Atlas in Rust", evidence: "I write Atlas in Rust" }],
      }),
    );
    const deps = makeDeps({ modelPortFactory: () => learner.port });
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I write Atlas in Rust.");
    writeTurn(deps, chat, "I use Vim.");
    await expect(memoryLearningRuntime(deps).runPass("inactivity", undefined)).resolves.toBe(
      "unavailable",
    );
    expect(bodies(deps, chat)).toEqual([]);
    expect(deps.store.memoryLearning?.listChatsWithPending(8)).toEqual([chat.chatId]);
  });

  it("retries an answered window from the turn whose position could not be saved", async () => {
    const learner = promptLearner();
    const deps = makeDeps({ modelPortFactory: () => learner.port });
    const chat = makeChat(deps);
    const store = deps.store.memoryLearning;
    if (store === undefined) throw new Error("learning store missing");
    const facts = ["I live in Berlin.", "I use Vim.", "I write Atlas in Rust."];
    for (const fact of facts) writeTurn(deps, chat, fact);
    const pending = store.listPending(chat.chatId, 8);
    const runtime = memoryLearningRuntime(deps);
    const advance = store.advance.bind(store);
    const fault = vi
      .spyOn(store, "advance")
      .mockImplementationOnce(advance)
      .mockImplementationOnce(() => {
        throw new Error("synthetic second cursor write failure");
      });
    try {
      await expect(runtime.runPass("inactivity", undefined)).resolves.toBe("failed");
    } finally {
      fault.mockRestore();
    }
    expect(store.readPosition(chat.chatId)).toEqual(pending[1]?.position);
    expect(store.listPending(chat.chatId, 8)).toEqual(pending.slice(2));
    expect(bodies(deps, chat)).toEqual(facts.slice(0, 2));
    await expect(runtime.runPass("retry", undefined)).resolves.toBe("completed");
    expect(learner.prompts.map((prompt) => windowTurns(prompt).map(({ said }) => said))).toEqual([
      facts,
      facts.slice(1),
    ]);
    expect(bodies(deps, chat)).toEqual(facts);
    expect(store.listPending(chat.chatId, 8)).toEqual([]);
  });

  it("leaves both turns pending when the learner answers a cancelled window", async () => {
    const entered = deferred<AbortSignal>();
    const release = deferred<undefined>();
    const learner = promptLearner();
    const late: ModelPort = {
      async call(request, signal): Promise<NormalizedResponse> {
        entered.resolve(signal);
        await release.promise;
        return learner.port.call(request, signal);
      },
    };
    const deps = makeDeps({ modelPortFactory: () => late });
    const chat = makeChat(deps);
    const first = writeTurn(deps, chat, "I use Vim.");
    const second = writeTurn(deps, chat, "I live in Berlin.");
    const pass = memoryLearningRuntime(deps).runPass("inactivity", undefined);
    const signal = await entered.promise;
    const turn = runSerializedChatTurn(
      deps,
      chat.chatId,
      new AbortController().signal,
      () => "ok",
      undefined,
      "test-chat-turn",
    );
    release.resolve(undefined);
    expect(signal.aborted).toBe(true);
    await expect(pass).resolves.toBe("cancelled");
    await expect(turn).resolves.toBe("ok");
    expect(windowTurns(learner.prompts[0] ?? "")).toHaveLength(2);
    expect(bodies(deps, chat)).toEqual([]);
    expect(deps.store.memoryLearning?.listPending(chat.chatId, 8).map(({ id }) => id)).toEqual([
      first.userId,
      first.assistantId,
      second.userId,
      second.assistantId,
    ]);
  });

  it("learns an update as new when its earlier window item lacks evidence", async () => {
    const learner = promptLearner((prompt) => {
      const items = windowTurns(prompt).map(({ turn, said }) => ({
        turn,
        body: said,
        evidence: turn === 1 ? "Absent from the first turn." : said,
        about: "self",
        type: "fact",
        relation: turn === 1 ? "new" : "update",
        related: null,
        earlier: turn === 1 ? null : 1,
      }));
      return JSON.stringify({ items });
    });
    const deps = makeDeps({ modelPortFactory: () => learner.port });
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I use PostgreSQL 14.");
    writeTurn(deps, chat, "I use PostgreSQL 16.");
    await expect(memoryLearningRuntime(deps).runPass("inactivity", undefined)).resolves.toBe(
      "completed",
    );
    expect(learner.prompts).toHaveLength(1);
    expect(bodies(deps, chat)).toEqual(["I use PostgreSQL 16."]);
    expect(learned(deps, chat, ["superseded"])).toEqual([]);
  });

  it("asks a turn alone after its window failed, so a model that names no turn still learns", async () => {
    // A model that never names a turn: readable only when one turn is asked.
    const learner = promptLearner((prompt) =>
      JSON.stringify({
        items: windowTurns(prompt).map(({ said }) => ({
          body: said,
          evidence: said,
          about: "self",
          type: "fact",
          relation: "new",
        })),
      }),
    );
    const deps = makeDeps({ modelPortFactory: () => learner.port });
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I write Atlas in Rust.");
    writeTurn(deps, chat, "I use Vim.");
    const runtime = memoryLearningRuntime(deps);
    await expect(runtime.runPass("inactivity", undefined)).resolves.toBe("unavailable");
    await runtime.runPass("inactivity", undefined);
    await runtime.runPass("inactivity", undefined);
    await runtime.runPass("inactivity", undefined);
    expect(bodies(deps, chat)).toEqual(["I use Vim.", "I write Atlas in Rust."]);
    expect(learner.prompts.map((prompt) => windowTurns(prompt).length)).toEqual([2, 1, 1]);
    expect(deps.store.memoryLearning?.listChatsWithPending(8)).toEqual([]);
  });

  it("counts turns beyond the pending page before advancing the cursor", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const deps = makeDeps({ modelPortFactory: () => fakeLearner().port });
    const chat = makeChat(deps);
    for (let i = 0; i < 35; i += 1) writeTurn(deps, chat, `I use tool ${String(i)}.`);
    const runtime = memoryLearningRuntime(deps);
    await runtime.runPass("inactivity", undefined);
    await runtime.runPass("inactivity", undefined);
    const passes = sink.events.filter((event) => event.op === "memory.learn.pass.settled");
    expect(passes.map((event) => event.extra?.backlogTurnCount)).toEqual([35, 19]);
  });

  it("records the backlog a pass found: every waiting turn and the oldest one's age", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const deps = makeDeps({ modelPortFactory: () => fakeLearner().port });
    const chat = makeChat(deps);
    const oldest = writeTurnAt(deps, chat, "I write Atlas in Rust.");
    writeTurn(deps, chat, "I live in Berlin.");
    writeTurn(deps, chat, "I use Vim.");
    // The pass reads the oldest waiting turn 9 s after it was written.
    const now = vi.spyOn(Date, "now").mockReturnValue(oldest + 9_000);
    try {
      await expect(memoryLearningRuntime(deps).runPass("inactivity", undefined)).resolves.toBe(
        "completed",
      );
    } finally {
      now.mockRestore();
    }
    const settled = sink.events.find((event) => event.op === "memory.learn.pass.settled");
    expect(settled?.extra).toMatchObject({
      backlogTurnCount: 3,
      learnedTurnCount: 3,
      oldestBacklogAgeMs: 9_000,
    });
  });

  it("records no negative backlog age when the message's time lies ahead of the pass", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const deps = makeDeps({ modelPortFactory: () => fakeLearner().port });
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I write Atlas in Rust.");
    // The system clock moved back after the message was written.
    const now = vi.spyOn(Date, "now").mockReturnValue(clock - 60_000);
    try {
      await expect(memoryLearningRuntime(deps).runPass("inactivity", undefined)).resolves.toBe(
        "completed",
      );
    } finally {
      now.mockRestore();
    }
    const settled = sink.events.find((event) => event.op === "memory.learn.pass.settled");
    expect(settled?.extra).toMatchObject({ backlogTurnCount: 1, oldestBacklogAgeMs: 0 });
  });

  it("skips a turn without words: no model call, the position moves on", async () => {
    const learner = fakeLearner();
    const deps = makeDeps({ modelPortFactory: () => learner.port });
    const chat = makeChat(deps);
    writeTurn(deps, chat, "👍");
    await expect(memoryLearningRuntime(deps).runPass("inactivity", undefined)).resolves.toBe(
      "completed",
    );
    expect(learner.calls()).toBe(0);
    expect(deps.store.memoryLearning?.listChatsWithPending(8)).toEqual([]);
  });

  it("skips a turn without words even while no model is available", async () => {
    const deps = makeDeps({ modelPortFactory: () => undefined });
    const chat = makeChat(deps);
    writeTurn(deps, chat, "?!");
    await expect(memoryLearningRuntime(deps).runPass("inactivity", undefined)).resolves.toBe(
      "completed",
    );
    expect(deps.store.memoryLearning?.listChatsWithPending(8)).toEqual([]);
  });

  it("records a pass's start and end under its own id, linked to what triggered it", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const learner = fakeLearner();
    const deps = makeDeps({ modelPortFactory: () => learner.port });
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I write Atlas in Rust.");
    await expect(
      memoryLearningRuntime(deps).runPass("chat-change", "request-correlation"),
    ).resolves.toBe("completed");
    const started = sink.events.find((event) => event.op === "memory.learn.pass.started");
    const settled = sink.events.find((event) => event.op === "memory.learn.pass.settled");
    if (started === undefined || settled === undefined) throw new Error("expected pass lines");
    expect(
      expectActivityLogProof("memory.learn.pass.started.line", formatActivityLogProofLine(started)),
    ).toMatchObject({ trigger: "chat-change", chatCount: 1 });
    expect(
      expectActivityLogProof("memory.learn.pass.settled.line", formatActivityLogProofLine(settled)),
    ).toMatchObject({
      trigger: "chat-change",
      outcome: "completed",
      chatCount: 1,
      turnCount: 1,
      learnedTurnCount: 1,
      actionCount: 1,
      pendingChatCount: 0,
      backlogTurnCount: 1,
    });
    expect(settled.correlationId).toBe(started.correlationId);
    expect(started.parentCorrelationId).toBe("request-correlation");
    // Neither the person's words nor the learned fact enters the log.
    expect(JSON.stringify(sink.events)).not.toContain("Atlas");
  });

  it("links the pass after a Chat turn to that turn, not to the end of the turn's work", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const learner = fakeLearner();
    const deps = makeDeps({ modelPortFactory: () => learner.port });
    const chat = makeChat(deps);
    // The turn is committed and noted while its Chat work still runs; the pause starts when it ends.
    const noted = await runSerializedChatTurn(
      deps,
      chat.chatId,
      new AbortController().signal,
      () => writeTurn(deps, chat, "I write Atlas in Rust."),
      undefined,
      "test-chat-turn",
    );
    if (typeof noted !== "object") throw new Error("expected the turn to run");
    await vi.advanceTimersByTimeAsync(16_000);
    await vi.waitFor(() => {
      expect(bodies(deps, chat)).toEqual(["I write Atlas in Rust."]);
    });
    const started = sink.events.find((event) => event.op === "memory.learn.pass.started");
    expect(started?.parentCorrelationId).toBe(noted.assistantId);
  });

  it("links the pass that resumes a cancelled one to it when the Chat work noted no turn", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const learner = fakeLearner();
    const signals: AbortSignal[] = [];
    const firstSlow: ModelPort = {
      call(request, signal): Promise<NormalizedResponse> {
        if (signals.length > 0) return learner.port.call(request, signal);
        signals.push(signal);
        return new Promise<NormalizedResponse>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        });
      },
    };
    const deps = makeDeps({ modelPortFactory: () => firstSlow });
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I write Atlas in Rust.");
    const pass = memoryLearningRuntime(deps).runPass("inactivity", undefined);
    await vi.waitFor(() => {
      expect(signals).toHaveLength(1);
    });
    // Chat work that notes no turn, such as a Chat with memory off, cancels the pass.
    await runSerializedChatTurn(
      deps,
      chat.chatId,
      new AbortController().signal,
      async () => {
        await expect(pass).resolves.toBe("cancelled");
      },
      undefined,
      "test-chat-turn",
    );
    await vi.advanceTimersByTimeAsync(16_000);
    await vi.waitFor(() => {
      expect(bodies(deps, chat)).toEqual(["I write Atlas in Rust."]);
    });
    const started = sink.events.filter((event) => event.op === "memory.learn.pass.started");
    expect(started).toHaveLength(2);
    expect(started[1]?.parentCorrelationId).toBe(started[0]?.correlationId);
  });

  it("never hands capture the text of an attached document", async () => {
    const prompts: string[] = [];
    const learner = fakeLearner();
    const recording: ModelPort = {
      call(request, signal): Promise<NormalizedResponse> {
        prompts.push(JSON.stringify(request.messages));
        return learner.port.call(request, signal);
      },
    };
    const deps = makeDeps({ modelPortFactory: () => recording });
    const chat = makeChat(deps);
    clock += 1_000;
    const user = deps.store.createMessage({
      ...NO_RUN,
      chatId: chat.chatId,
      role: "user",
      content: "I write Atlas in Rust.",
      timestamp: clock,
      documentContext: [
        {
          id: "doc-1",
          displayName: "notes.txt",
          mimeType: "text/plain",
          sizeBytes: 64,
          extractedBytes: 64,
          truncated: false,
          text: "I live in Lisbon. The attachment owner prefers Go.",
        },
      ],
    });
    const assistant = deps.store.createMessage({
      ...NO_RUN,
      chatId: chat.chatId,
      role: "assistant",
      content: "Noted.",
      timestamp: clock + 1,
    });
    memoryLearningRuntime(deps).noteTurn({ messageId: user.id, surface: "desktop" }, assistant.id);
    await expect(memoryLearningRuntime(deps).runPass("inactivity", undefined)).resolves.toBe(
      "completed",
    );
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toContain("Lisbon");
    expect(prompts[0]).not.toContain("attachment owner");
    expect(bodies(deps, chat)).toEqual(["I write Atlas in Rust."]);
  });

  it("learns dictated words like typed words and never the spoken answer", async () => {
    // The answer claims a fact in the first person; a model that proposes it is still refused,
    // because a learned fact must stand verbatim in the person's own words.
    const answer = "I live in Munich.";
    const fromAnswer: ModelPort = {
      call(request): Promise<NormalizedResponse> {
        const said = request.messages.at(-1)?.content;
        const own = JSON.parse(salienceAnswer(typeof said === "string" ? said : "")) as {
          readonly items: readonly Record<string, unknown>[];
        };
        const claimed = { ...own.items[0], body: answer, evidence: answer };
        return Promise.resolve(
          response(request.modelId, JSON.stringify({ items: [...own.items, claimed] })),
        );
      },
    };
    const deps = makeDeps({ modelPortFactory: () => fromAnswer });
    const chat = makeChat(deps);
    clock += 1_000;
    const user = deps.store.createMessage({
      ...NO_RUN,
      chatId: chat.chatId,
      role: "user",
      content: "I write Atlas in Rust.",
      timestamp: clock,
    });
    const assistant = deps.store.createMessage({
      ...NO_RUN,
      chatId: chat.chatId,
      role: "assistant",
      content: answer,
      timestamp: clock + 1,
    });
    memoryLearningRuntime(deps).noteTurn({ messageId: user.id, surface: "voice" }, assistant.id);
    await memoryLearningRuntime(deps).runPass("inactivity", undefined);
    const records = learned(deps, chat);
    expect(records.map((record) => record.body)).toEqual(["I write Atlas in Rust."]);
    expect(records[0]?.provenance.sourceMessageIds).toEqual([user.id]);
  });

  // Chat corrections arrive as the person's next turn and use the same supersession graph.
  const FULL_ACCESS_CEILING = { codingRuntimeDeploymentCeiling: "autonomous-delivery" } as const;
  it.each([
    ["after the first statement was learned", true, "autonomous-delivery"],
    ["while both statements were still pending", false, "autonomous-delivery"],
    ["at once in Ask for approval", true, "governed-assist"],
  ] as const)("replaces a corrected fact %s", async (_name, learnBetween, mode) => {
    const deps = makeDeps(FULL_ACCESS_CEILING);
    const chat = makeChat(deps);
    const runtime = memoryLearningRuntime(deps);
    writeTurn(deps, chat, "I use PostgreSQL 14.", true, mode);
    if (learnBetween) await runtime.runPass("inactivity", undefined);
    writeTurn(deps, chat, "I use PostgreSQL 16.", true, mode);
    await runtime.runPass("inactivity", undefined);
    expect(learned(deps, chat, ["accepted"]).map(({ body }) => body)).toEqual([
      "I use PostgreSQL 16.",
    ]);
    expect(learned(deps, chat, ["superseded"]).map(({ body }) => body)).toEqual([
      "I use PostgreSQL 14.",
    ]);
    expect(learned(deps, chat, ["proposed"])).toEqual([]);
  });

  // The routine-fact refusal a Chat turn used to give at once (#4205 L3 moved learning here).
  it("learns no routine fact while the operator ceiling restricts Memory, even in Full access", async () => {
    const deps = makeDeps(FULL_ACCESS_CEILING);
    const restricted: UiHandlerDeps = {
      ...deps,
      memoryDeploymentCeiling: "governed-assist",
      memoryDeploymentCeilingConfigured: true,
    };
    const chat = makeChat(restricted);
    writeTurn(restricted, chat, "I write Atlas in Rust.", true, "autonomous-delivery");
    await memoryLearningRuntime(restricted).runPass("inactivity", undefined);
    expect(learned(restricted, chat, ["accepted", "proposed"])).toEqual([]);
  });

  it("keeps the previous fact when the operator restricts learning its replacement", async () => {
    const deps = makeDeps(FULL_ACCESS_CEILING);
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I use PostgreSQL 14.", true, "autonomous-delivery");
    await memoryLearningRuntime(deps).runPass("inactivity", undefined);
    const restricted: UiHandlerDeps = {
      ...deps,
      memoryDeploymentCeiling: "governed-assist",
      memoryDeploymentCeilingConfigured: true,
    };
    writeTurn(restricted, chat, "I use PostgreSQL 16.", true, "autonomous-delivery");
    await memoryLearningRuntime(restricted).runPass("inactivity", undefined);
    expect(learned(deps, chat, ["accepted"]).map(({ body }) => body)).toEqual([
      "I use PostgreSQL 14.",
    ]);
    expect(learned(deps, chat, ["proposed", "superseded"])).toEqual([]);
  });

  it("reports a failing pass, frees the runtime and retries later", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const deps = makeDeps({ env: { KEIKO_MEMORY_LEARNING_IDLE_MS: "3600000" } });
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I write Atlas in Rust.");
    const store = deps.store.memoryLearning;
    if (store === undefined) throw new Error("learning store missing");
    const listPending = store.listPending;
    let broken = true;
    Object.assign(store, {
      listPending: (chatId: string, limit: number) => {
        if (broken) throw new Error("database is locked");
        return listPending(chatId, limit);
      },
    });
    const runtime = memoryLearningRuntime(deps);
    await expect(runtime.runPass("inactivity", undefined)).resolves.toBe("failed");
    const settled = sink.events.find((event) => event.op === "memory.learn.pass.settled");
    expect(settled?.extra).toMatchObject({ outcome: "failed" });
    broken = false;
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => {
      expect(bodies(deps, chat)).toEqual(["I write Atlas in Rust."]);
    });
  });

  it("learns a turn whose answer was lost and does not loop on it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const learner = fakeLearner();
    const deps = makeDeps({
      modelPortFactory: () => learner.port,
      env: { KEIKO_MEMORY_LEARNING_IDLE_MS: "3600000" },
    });
    const chat = makeChat(deps);
    clock += 1_000;
    const user = deps.store.createMessage({
      ...NO_RUN,
      chatId: chat.chatId,
      role: "user",
      content: "I write Atlas in Rust.",
      timestamp: clock,
    });
    memoryLearningRuntime(deps).noteTurn({ messageId: user.id, surface: "desktop" }, user.id);
    await memoryLearningRuntime(deps).runPass("inactivity", undefined);
    expect(bodies(deps, chat)).toEqual(["I write Atlas in Rust."]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(learner.calls()).toBe(1);
    expect(deps.store.memoryLearning?.listChatsWithPending(8)).toEqual([]);
  });

  it("adds nothing when a stopped pass learns the same message again", async () => {
    const deps = makeDeps();
    const chat = makeChat(deps);
    const turn = writeTurn(deps, chat, "I write Atlas in Rust.");
    await memoryLearningRuntime(deps).runPass("inactivity", undefined);
    const [record] = learned(deps, chat);
    if (record === undefined) throw new Error("expected the learned fact");
    const before = vaultOf(deps).getAccessStats([record.id]).get(record.id);
    // As if Keiko stopped after the vault write and before the Chat's position moved.
    const again = await learnStoredTurn(
      deps,
      {
        request: {
          content: "I write Atlas in Rust.",
          sourceMessageId: turn.userId,
          memory: { enabled: true },
        },
        context: {
          userId: "local-operator" as never,
          workspaceId: chat.projectPath as never,
          projectId: chat.projectPath as never,
          conversationId: chat.chatId as never,
        },
        modelId: "gpt-test",
        assistantText: "Noted.",
        surface: "desktop",
        correlationId: turn.assistantId,
        parentCorrelationId: turn.assistantId,
      },
      new AbortController().signal,
    );
    expect(again.outcome).toBe("learned");
    expect(bodies(deps, chat)).toEqual(["I write Atlas in Rust."]);
    expect(vaultOf(deps).getAccessStats([record.id]).get(record.id)).toEqual(before);
  });

  it("counts a confirmation only when it comes from a separate message", async () => {
    const modelId = "text-embedding-3-large";
    const embedding = { ok: true, value: { vector: Float32Array.from([1, 0]), modelId } } as const;
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const deps = makeDeps({
      config: {
        providers: [
          {
            modelId,
            baseUrl: "https://gateway.example.test/v1",
            apiKey: "fixture",
            timeoutMs: 1000,
            maxRetries: 0,
            retryBaseDelayMs: 100,
          },
        ],
        circuitBreaker: { failureThreshold: 3, cooldownMs: 1_000, halfOpenProbes: 1 },
      },
      localKnowledgeEmbeddingRequest: () => Promise.resolve(embedding),
    });
    const chat = makeChat(deps);
    const runtime = memoryLearningRuntime(deps);
    const original = writeTurn(
      deps,
      chat,
      // The same fact twice in one message, in the same words (#4698).
      "I write Atlas in Rust. I write Atlas in Rust.",
    );
    await expect(runtime.runPass("inactivity", undefined)).resolves.toBe("completed");
    const [record] = learned(deps, chat);
    if (record === undefined) throw new Error("expected the learned fact");
    expect(record.provenance.sourceMessageIds).toEqual([original.userId]);
    const vault = vaultOf(deps);
    const confirmations = (): number =>
      vault.getAccessStats([record.id]).get(record.id)?.accessCount ?? 0;
    const afterOriginal = confirmations();

    // A restatement in the same words (#4698); a reworded repeat is kept as a fact of its own, see
    // memory-embedding.test.ts.
    const repeat = writeTurn(deps, chat, "I write Atlas in Rust.");
    expect(repeat.userId).not.toBe(original.userId);
    await expect(runtime.runPass("inactivity", undefined)).resolves.toBe("completed");

    expect(learned(deps, chat).map((fact) => fact.id)).toEqual([record.id]);
    const novelty = sink.events.filter((event) => event.op === "memory.capture.novelty-gate");
    // The restatements are settled as the same fact by the text rule before the novelty gate
    // (#4698: similarity alone never merges), so only the first statement reaches it.
    expect(novelty.map((event) => event.extra?.outcome)).toEqual(["inserted"]);
    expect([afterOriginal, confirmations()]).toEqual([0, 1]);
    const relations = sink.events.filter((event) => event.op === "memory.learn.relation");
    // The repeat inside the first message adds nothing and counts nothing; only the separate one
    // confirms.
    expect(relations.map((event) => event.extra?.decision)).toEqual(["new", "confirmed"]);
  });

  it("does not count a confirmation again after a cursor failure and restart", async () => {
    const storePath = join(tempDir("keiko-learning-store-"), "ui.db");
    const vaultDir = tempDir("keiko-learning-vault-");
    const store = withMemoryAllowed(createNodeUiStore(storePath));
    const deps = makeDeps({ store, memoryVault: makeVault(vaultDir) });
    const chat = makeChat(deps);
    const runtime = memoryLearningRuntime(deps);
    const statement = "I write Atlas in Rust.";
    writeTurn(deps, chat, statement);
    await expect(runtime.runPass("inactivity", undefined)).resolves.toBe("completed");
    const [record] = learned(deps, chat);
    if (record === undefined) throw new Error("expected the learned fact");
    writeTurn(deps, chat, statement);
    const learningStore = store.memoryLearning;
    if (learningStore === undefined) throw new Error("learning store missing");
    const failAdvance = vi.spyOn(learningStore, "advance").mockImplementationOnce(() => {
      throw new Error("synthetic cursor write failure");
    });
    await expect(runtime.runPass("inactivity", undefined)).resolves.toBe("failed");
    failAdvance.mockRestore();
    expect(vaultOf(deps).getAccessStats([record.id]).get(record.id)?.accessCount).toBe(1);
    expect(learningStore.listChatsWithPending(8)).toEqual([chat.chatId]);
    disposeMemoryLearningRuntime(deps);
    store.close();

    const reopened = createNodeUiStore(storePath);
    const restartedDeps = makeDeps({ store: reopened, memoryVault: makeVault(vaultDir) });
    const restarted = memoryLearningRuntime(restartedDeps);
    await expect(restarted.runPass("retry", undefined)).resolves.toBe("completed");
    expect(reopened.memoryLearning?.listChatsWithPending(8)).toEqual([]);
    const vault = vaultOf(restartedDeps);
    expect(vault.getAccessStats([record.id]).get(record.id)?.accessCount).toBe(1);
    writeTurn(restartedDeps, chat, statement);
    await expect(restarted.runPass("inactivity", undefined)).resolves.toBe("completed");
    expect(vault.getAccessStats([record.id]).get(record.id)?.accessCount).toBe(2);
    disposeMemoryLearningRuntime(restartedDeps);
    reopened.close();
  });

  it("does not start while an answer runs", async () => {
    const learner = fakeLearner();
    const deps = makeDeps({ modelPortFactory: () => learner.port });
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I write Atlas in Rust.");
    let release!: () => void;
    const answering = runSerializedChatTurn(
      deps,
      chat.chatId,
      new AbortController().signal,
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
      undefined,
      "test-chat-turn",
    );
    await expect(memoryLearningRuntime(deps).runPass("inactivity", undefined)).resolves.toBe(
      undefined,
    );
    expect(learner.calls()).toBe(0);
    release();
    await answering;
  });

  it("neither loses nor duplicates learning across a restart", async () => {
    const storeDir = tempDir("keiko-learning-store-");
    const vaultDir = tempDir("keiko-learning-vault-");
    const openStore = (): UiStore => createNodeUiStore(join(storeDir, "ui.db"));
    let store = withMemoryAllowed(openStore());
    const vault = makeVault(vaultDir);
    let calls = 0;
    // The first start dies while learning the second turn.
    const dying: ModelPort = {
      call(request, signal): Promise<NormalizedResponse> {
        calls += 1;
        if (calls === 2) {
          return new Promise<NormalizedResponse>((_resolve, reject) => {
            signal.addEventListener("abort", () => {
              reject(new Error("stopped"));
            });
          });
        }
        return fakeLearner().port.call(request, signal);
      },
    };
    let deps = makeDeps({ store, memoryVault: vault, modelPortFactory: () => dying });
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I write Atlas in Rust.");
    // A turn written with memory off ends the first learner call's window (#4844), so the second
    // call reads the last two turns.
    writeTurn(deps, chat, "Something I keep to myself.", false);
    writeTurn(deps, chat, "I live in Hamburg.");
    writeTurn(deps, chat, "I drink tea.");
    const pass = memoryLearningRuntime(deps).runPass("inactivity", undefined);
    await vi.waitFor(() => {
      expect(calls).toBe(2);
    });
    disposeMemoryLearningRuntime(deps);
    await pass;
    store.close();
    expect(bodies(deps, chat)).toEqual(["I write Atlas in Rust."]);

    store = openStore();
    deps = makeDeps({ store, memoryVault: vault });
    // The restart learns the leftover once, without the first fact twice.
    // A restart waits a fixed five seconds before its first pass, so this test outlives the
    // default five-second test timeout by design; its own bound is the wait below.
    memoryLearningRuntime(deps).start();
    await vi.waitFor(
      () => {
        expect(bodies(deps, chat)).toEqual([
          "I drink tea.",
          "I live in Hamburg.",
          "I write Atlas in Rust.",
        ]);
      },
      { timeout: 10_000 },
    );
    expect(learned(deps, chat)).toHaveLength(3);
    store.close();
  }, 20_000);

  it("learns nothing from a deleted Chat", async () => {
    const learner = fakeLearner();
    const deps = makeDeps({ modelPortFactory: () => learner.port });
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I write Atlas in Rust.");
    deps.store.deleteChat(chat.chatId);
    await expect(memoryLearningRuntime(deps).runPass("inactivity", undefined)).resolves.toBe(
      undefined,
    );
    expect(learner.calls()).toBe(0);
  });

  it("keeps the work pending without an error while the model is unavailable", async () => {
    let available = false;
    const learner = fakeLearner();
    const deps = makeDeps({ modelPortFactory: () => (available ? learner.port : undefined) });
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I write Atlas in Rust.");
    await expect(memoryLearningRuntime(deps).runPass("inactivity", undefined)).resolves.toBe(
      "unavailable",
    );
    expect(deps.store.memoryLearning?.listChatsWithPending(8)).toEqual([chat.chatId]);
    available = true;
    await expect(memoryLearningRuntime(deps).runPass("retry", undefined)).resolves.toBe(
      "completed",
    );
    expect(bodies(deps, chat)).toEqual(["I write Atlas in Rust."]);
  });

  it("continues to a healthy Chat after eight unavailable Chats, then retries them", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const learner = fakeLearner();
    let recovered = false;
    const deps = makeDeps({
      env: { KEIKO_MEMORY_LEARNING_IDLE_MS: "3600000" },
      modelPortFactory: (id) => (id === "healthy-model" || recovered ? learner.port : undefined),
    });
    const projectPath = tempDir("keiko-learning-backlog-");
    deps.store.createProject(projectPath);
    for (let index = 0; index < 8; index += 1) {
      const chat = deps.store.createChat(projectPath, "Unavailable", "unavailable-model");
      writeTurn(deps, { chatId: chat.id, projectPath }, "I use a workshop computer.");
    }
    const { id: chatId } = deps.store.createChat(projectPath, "Healthy", "healthy-model");
    const healthy = { chatId, projectPath };
    writeTurn(deps, healthy, "I use Vim.");
    const runtime = memoryLearningRuntime(deps);
    await expect(runtime.runPass("inactivity", undefined)).resolves.toBe("unavailable");
    expect(learner.calls()).toBe(0);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(learner.calls()).toBe(1);
    expect(bodies(deps, healthy)).toContain("I use Vim.");
    expect(deps.store.memoryLearning?.listChatsWithPending(9)).toHaveLength(8);

    recovered = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(learner.calls()).toBe(9);
    expect(deps.store.memoryLearning?.listChatsWithPending(9)).toEqual([]);
  });

  it("drains healthy quota continuations before retrying unavailable Chats", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const learner = fakeLearner();
    let unavailableAttempts = 0;
    const deps = makeDeps({
      env: { KEIKO_MEMORY_LEARNING_IDLE_MS: "3600000" },
      modelPortFactory: (id) => {
        if (id === "healthy-model") return learner.port;
        unavailableAttempts += 1;
        return undefined;
      },
    });
    const projectPath = tempDir("keiko-learning-healthy-quota-");
    deps.store.createProject(projectPath);
    for (let index = 0; index < 8; index += 1) {
      const chat = deps.store.createChat(projectPath, "Unavailable", "unavailable-model");
      writeTurn(deps, { chatId: chat.id, projectPath }, "I use a workshop computer.");
    }
    const { id: chatId } = deps.store.createChat(projectPath, "Healthy", "healthy-model");
    const healthy = { chatId, projectPath };
    for (let index = 0; index < 33; index += 1) {
      writeTurn(deps, healthy, "I use Vim.");
    }
    const runtime = memoryLearningRuntime(deps);
    await expect(runtime.runPass("inactivity", undefined)).resolves.toBe("unavailable");
    expect(unavailableAttempts).toBe(8);
    // A pass reads 16 turns of a Chat, in learner calls of up to 8 turns each (#4844).
    await vi.advanceTimersByTimeAsync(1_000);
    expect(learner.calls()).toBe(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(learner.calls()).toBe(4);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(learner.calls()).toBe(5);
    const [record] = learned(deps, healthy);
    if (record === undefined) throw new Error("expected the learned fact");
    expect(bodies(deps, healthy)).toEqual(["I use Vim."]);
    expect(vaultOf(deps).getAccessStats([record.id]).get(record.id)?.accessCount).toBe(32);
    expect(unavailableAttempts).toBe(8);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(unavailableAttempts).toBe(8);
    await vi.advanceTimersByTimeAsync(1);
    expect(unavailableAttempts).toBe(16);
  });

  it.each([63, 64, 128])(
    "continues past %i leading system messages to marked user work",
    async (systemCount) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const learner = fakeLearner();
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      const deps = makeDeps({
        env: { KEIKO_MEMORY_LEARNING_IDLE_MS: "3600000" },
        modelPortFactory: () => learner.port,
      });
      const chat = makeChat(deps);
      for (let index = 0; index < systemCount; index += 1) {
        clock += 1_000;
        deps.store.createMessage({
          ...NO_RUN,
          chatId: chat.chatId,
          role: "system",
          content: "A synthetic context marker.",
          timestamp: clock,
        });
      }
      writeTurn(deps, chat, "I use Vim.");
      await expect(memoryLearningRuntime(deps).runPass("inactivity", undefined)).resolves.toBe(
        "completed",
      );
      await vi.advanceTimersByTimeAsync(2_000);
      expect(learner.calls()).toBe(1);
      expect(bodies(deps, chat)).toEqual(["I use Vim."]);
      expect(deps.store.memoryLearning?.listChatsWithPending(1)).toEqual([]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(learner.calls()).toBe(1);
      if (systemCount >= 64) {
        expect(
          sink.events.find((event) => event.op === "memory.learn.pass.settled")?.extra,
        ).toMatchObject({ turnCount: 0, pendingChatCount: 1 });
      }
    },
  );

  it("does not continue into unmarked trailing work after the final marked source", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const learner = fakeLearner();
    const deps = makeDeps({
      env: { KEIKO_MEMORY_LEARNING_IDLE_MS: "3600000" },
      modelPortFactory: () => learner.port,
    });
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I use Vim.");
    for (let index = 0; index < 32; index += 1) {
      writeTurn(deps, chat, "I work with Rust.", false);
    }
    const runtime = memoryLearningRuntime(deps);
    await expect(runtime.runPass("inactivity", undefined)).resolves.toBe("completed");
    const position = deps.store.memoryLearning?.readPosition(chat.chatId);
    expect(deps.store.memoryLearning?.listChatsWithPending(1)).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(deps.store.memoryLearning?.readPosition(chat.chatId)).toEqual(position);
    expect(sink.events.filter((event) => event.op === "memory.learn.pass.settled")).toHaveLength(1);
    expect(learner.calls()).toBe(1);
  });

  it("applies a forget to what was still waiting to be learned", async () => {
    const deps = makeDeps();
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I live in Hamburg.");
    writeTurn(deps, chat, "I write Atlas in Rust.");
    // The person asked while nothing was learned yet: nothing matched then.
    writeTurn(deps, chat, "Forget that I live in Hamburg.");
    await memoryLearningRuntime(deps).runPass("inactivity", undefined);
    expect(bodies(deps, chat)).toEqual(["I write Atlas in Rust."]);
  });

  // #4698 review: a named Forget reaches the pending turn it names whatever the switch says when the
  // person asks, and the named fact is never stored on its way to being erased.
  it("applies a named forget written under an invalid operator value", async () => {
    const deps = makeDeps();
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I live in Hamburg.");
    writeTurn(deps, chat, "I write Atlas in Rust.");
    const invalid: UiHandlerDeps = { ...deps, memoryOperatorSwitch: "invalid" };
    writeTurn(invalid, chat, "Forget that I live in Hamburg.");
    await expect(memoryLearningRuntime(deps).runPass("inactivity", undefined)).resolves.toBe(
      "completed",
    );
    expect(bodies(deps, chat)).toEqual(["I write Atlas in Rust."]);
  });

  it("applies a named forget written in a Chat that opted out of memory", async () => {
    const deps = makeDeps();
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I live in Hamburg.");
    const forget = writeTurn(deps, chat, "Forget that I live in Hamburg.", false);
    markCommittedTurnForLearning(
      deps,
      { memory: { enabled: false }, sourceMessageId: forget.userId },
      chatContext(chat),
      forget.assistantId,
    );
    // Noting the erasure never makes the opted-out turn a source of learning.
    const noted = deps.store.memoryLearning
      ?.listPending(chat.chatId, 8)
      .find((message) => message.id === forget.userId);
    expect(noted?.learningSuppressed).toBe(true);
    await memoryLearningRuntime(deps).runPass("inactivity", undefined);
    expect(bodies(deps, chat)).toEqual([]);
  });

  it("notes a forget through the committed-turn entry under an invalid value in an opted-out Chat", async () => {
    const deps = makeDeps();
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I live in Hamburg.");
    const invalid: UiHandlerDeps = { ...deps, memoryOperatorSwitch: "invalid" };
    const forget = writeTurn(invalid, chat, "Forget that I live in Hamburg.", false);
    markCommittedTurnForLearning(
      invalid,
      { memory: { enabled: false }, sourceMessageId: forget.userId },
      chatContext(chat),
      forget.assistantId,
    );
    const next = writeTurn(deps, chat, "It is a lovely city.");
    // The noted forget is no pronoun context for the next turn.
    expect(
      deps.store.memoryLearning?.readPreviousUserText(chat.chatId, next.userId),
    ).toBeUndefined();
    await memoryLearningRuntime(deps).runPass("inactivity", undefined);
    expect(bodies(deps, chat)).not.toContain("I live in Hamburg.");
  });

  it("reads a stable pending Forget page once for multiple facts of a turn", async () => {
    const learner = promptLearner();
    const deps = makeDeps({ modelPortFactory: () => learner.port });
    const chat = makeChat(deps);
    const store = deps.store.memoryLearning;
    if (store === undefined) throw new Error("Missing learning store");
    writeTurn(deps, chat, "I live in Hamburg. I write Atlas in Rust. I use Vim.");
    writeTurn(deps, chat, "Forget that I live in Hamburg.");
    const reads = vi.spyOn(store, "listPendingErasures");
    await memoryLearningRuntime(deps).runPass("inactivity", undefined);
    expect(bodies(deps, chat)).toEqual(["I use Vim.", "I write Atlas in Rust."]);
    expect(reads).toHaveBeenCalledOnce();
  });

  it("sees a Forget written between the first check and the write of the same fact", async () => {
    const deps = makeDeps();
    const chat = makeChat(deps);
    const store = deps.store.memoryLearning;
    if (store === undefined) throw new Error("Missing learning store");
    writeTurn(deps, chat, "I live in Hamburg.");
    const read = store.listPendingErasures.bind(store);
    const reads = vi.spyOn(store, "listPendingErasures").mockImplementationOnce((...args) => {
      const rows = read(...args);
      writeTurn(deps, chat, "Forget that I live in Hamburg.");
      return rows;
    });
    await memoryLearningRuntime(deps).runPass("inactivity", undefined);
    expect(bodies(deps, chat)).toEqual([]);
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it("never stores a pending fact that a later pending forget names", async () => {
    const deps = makeDeps();
    const vault = vaultOf(deps);
    const inserted: string[] = [];
    const insert = vault.insertMemory.bind(vault);
    vi.spyOn(vault, "insertMemory").mockImplementation((record) => {
      inserted.push(record.body);
      return insert(record);
    });
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I live in Hamburg.");
    writeTurn(deps, chat, "I write Atlas in Rust.");
    writeTurn(deps, chat, "Forget that I live in Hamburg.");
    await memoryLearningRuntime(deps).runPass("inactivity", undefined);
    expect(bodies(deps, chat)).toEqual(["I write Atlas in Rust."]);
    expect(inserted).toEqual(["I write Atlas in Rust."]);
  });

  it("erases by replay what a forget noted before #4698 names", async () => {
    const deps = makeDeps();
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I live in Hamburg.");
    writeTurn(deps, chat, "I write Atlas in Rust.");
    writeForgetNotedBeforeErasures(deps, chat, "Forget that I live in Hamburg.");
    await memoryLearningRuntime(deps).runPass("inactivity", undefined);
    expect(bodies(deps, chat)).toEqual(["I write Atlas in Rust."]);
  });

  it("keeps a pinned fact a pending forget names (#4223)", async () => {
    const deps = makeDeps();
    const vault = vaultOf(deps);
    const insert = vault.insertMemory.bind(vault);
    vi.spyOn(vault, "insertMemory").mockImplementation((record) =>
      insert({ ...record, pinned: true }),
    );
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I live in Hamburg.");
    // A forget noted before #4698 reaches the fact only by replay, once it is stored.
    writeForgetNotedBeforeErasures(deps, chat, "Forget that I live in Hamburg.");
    await memoryLearningRuntime(deps).runPass("inactivity", undefined);
    // The id came from a word match, not from a row the person picked: the pin protects it.
    expect(bodies(deps, chat)).toEqual(["I live in Hamburg."]);
  });

  it.each(["on", "invalid"] as const)(
    "resumes a pending Forget after its audit store becomes writable with operator %s",
    async (memoryOperatorSwitch) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      const audit = toggleableErasureAudit();
      audit.allow(false);
      const idleMs = 60 * 60_000;
      const deps = makeDeps({
        env: { KEIKO_MEMORY_LEARNING_IDLE_MS: String(idleMs) },
        evidenceStore: audit.evidenceStore,
      });
      const chat = makeChat(deps);
      const runtime = memoryLearningRuntime(deps);
      writeTurn(deps, chat, "I use Vim.");
      writeForgetNotedBeforeErasures(deps, chat, "Forget that I use Vim.");
      writeTurn(deps, chat, "I drink tea.");

      await expect(runtime.runPass("inactivity", undefined)).resolves.toBe("unavailable");
      expect(bodies(deps, chat)).toEqual(["I use Vim."]);
      expect(deps.store.memoryLearning?.listChatsWithPending(8)).toEqual([chat.chatId]);
      expect(
        sink.events.find((event) => event.op === "memory.learn.pass.settled")?.extra,
      ).toMatchObject({ failedTurnCount: 1, forgottenPendingCount: 0, pendingChatCount: 1 });

      audit.allow(true);
      const available: UiHandlerDeps = { ...deps, memoryOperatorSwitch };
      memoryLearningRuntime(available);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(bodies(deps, chat)).toEqual(memoryOperatorSwitch === "on" ? ["I drink tea."] : []);
      expect(deps.store.memoryLearning?.listChatsWithPending(8)).toEqual(
        memoryOperatorSwitch === "on" ? [] : [chat.chatId],
      );
      expect(
        sink.events.filter((event) => event.op === "memory.learn.pass.settled").at(-1)?.extra,
      ).toMatchObject({ trigger: "retry", forgottenPendingCount: 1, pendingChatCount: 0 });
      if (memoryOperatorSwitch === "invalid") {
        memoryLearningRuntime(deps);
        await vi.advanceTimersByTimeAsync(idleMs);
        expect(bodies(deps, chat)).toEqual(["I drink tea."]);
      }
    },
  );

  it("keeps a statement forgotten by reference from being learned", async () => {
    const deps = makeDeps();
    const chat = makeChat(deps);
    writeTurn(deps, chat, "I live in Hamburg.");
    // "Vergiss das" leaves its forget record for the previous statement at message time.
    await forgetStatementNotLearned(
      deps,
      vaultOf(deps),
      "I live in Hamburg.",
      conversationMemoryScopes({
        userId: "local-operator" as never,
        workspaceId: chat.projectPath as never,
        projectId: chat.projectPath as never,
        conversationId: chat.chatId as never,
      }),
      "forget-correlation",
    );
    writeTurn(deps, chat, "Vergiss das.");
    await memoryLearningRuntime(deps).runPass("inactivity", undefined);
    expect(bodies(deps, chat)).toEqual([]);
  });

  // #4213 AC 7. Chat messages are not edited in place: `PATCH /api/chats/messages` cannot change a
  // user message's content and no UI path rewrites one, so a person who changes what they said sends
  // a new message. The edit is therefore learned as the person's later words, and the ordinary
  // supersession rule decides: the corrected fact replaces the old one (docs/memory/
  // memoria-viva-learning-passes.md). Removing `applyLearnedSupersession`
  // (memory-learned-facts.ts) turns the positive case red; the negative control below keeps the
  // rule honest: a model that does not call the second statement an update replaces nothing.
  const EARLIER = "I prefer tables for numbers.";
  const EDITED = "From now on I prefer lists for numbers.";

  async function learnEarlierThenEdited(secondRelation: "update" | "new"): Promise<{
    readonly deps: UiHandlerDeps;
    readonly chat: ChatFixture;
    readonly replacementId: string;
    readonly calls: () => number;
  }> {
    const answers = [
      { body: EARLIER, evidence: EARLIER, relation: "new", related: null },
      {
        body: EDITED,
        evidence: EDITED,
        relation: secondRelation,
        related: secondRelation === "update" ? 1 : null,
      },
    ];
    let calls = 0;
    const port: ModelPort = {
      call(request): Promise<NormalizedResponse> {
        const item = answers[calls];
        calls += 1;
        const items = [{ about: "self", type: "preference", ...item }];
        return Promise.resolve(response(request.modelId, JSON.stringify({ items })));
      },
    };
    const deps = makeDeps({ modelPortFactory: () => port });
    const chat = makeChat(deps);
    const runtime = memoryLearningRuntime(deps);
    writeTurn(deps, chat, EARLIER);
    await expect(runtime.runPass("inactivity", undefined)).resolves.toBe("completed");
    expect(bodies(deps, chat)).toEqual([EARLIER]);
    const replacement = writeTurn(deps, chat, EDITED);
    await expect(runtime.runPass("inactivity", undefined)).resolves.toBe("completed");
    return { deps, chat, replacementId: replacement.userId, calls: () => calls };
  }

  it("keeps both facts when the model does not call the later statement an update", async () => {
    const { deps, chat } = await learnEarlierThenEdited("new");
    expect(bodies(deps, chat)).toEqual([EARLIER, EDITED].sort());
    expect(learned(deps, chat, ["superseded"])).toEqual([]);
    const vault = vaultOf(deps);
    for (const record of learned(deps, chat)) {
      expect(vault.listOutgoingEdges(record.id)).toEqual([]);
    }
  });

  it("learns a changed statement as a later turn that supersedes the old fact", async () => {
    const earlier = EARLIER;
    const edited = EDITED;
    const { deps, chat, replacementId, calls } = await learnEarlierThenEdited("update");
    const runtime = memoryLearningRuntime(deps);

    expect(bodies(deps, chat)).toEqual([edited]);
    const vault = vaultOf(deps);
    const superseded = learned(deps, chat, ["superseded"]);
    expect(superseded.map((record) => record.body)).toEqual([earlier]);
    expect(superseded[0] === undefined ? [] : vault.listOutgoingEdges(superseded[0].id)).toEqual([
      expect.objectContaining({ kind: "supersedes" }),
    ]);
    const [live] = learned(deps, chat);
    expect(live?.provenance.sourceMessageIds).toEqual([replacementId]);

    // The earlier message is not read again, and nothing relearns the old value.
    await runtime.runPass("inactivity", undefined);
    expect(calls()).toBe(2);
    expect(bodies(deps, chat)).toEqual([edited]);

    const request = {
      content: edited,
      memory: { enabled: true, budgetTokens: 900, context: {} },
    } as unknown as SendDesktopChatRequest;
    const context = {
      userId: "local-operator" as never,
      workspaceId: chat.projectPath as never,
      projectId: chat.projectPath as never,
      conversationId: chat.chatId as never,
    };
    const retrieved = await buildMemoryResult(request, deps, context);
    // The replaced value is sent only labelled as an earlier value (#4205 L5).
    const supplied = [
      ...retrieved.context.memories.map((memory) => memory.bodyExcerpt),
      ...(retrieved.context.profile?.entries.map((entry) => entry.text) ?? []),
    ].join("\n");
    expect(supplied).toContain(edited);
    expect(supplied).not.toContain(earlier);
    expect(retrieved.context.memories.flatMap((memory) => memory.earlierValues ?? [])).toEqual([
      earlier,
    ]);
  });
});
