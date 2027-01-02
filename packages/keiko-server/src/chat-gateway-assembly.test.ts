import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildRedactor, createRunRegistry, type UiHandlerDeps } from "./index.js";
import { createInMemoryUiStore, type UiStore } from "./store/index.js";
import { withMemoryAllowed } from "./test-support/memory-on-store.js";
import {
  buildGatewayAssembly,
  prepareDesktopChatPrompt,
  captureGatewayTurnSnapshot,
  type GatewayTurnSnapshot,
  type SendDesktopChatRequest,
} from "./chat-handlers.js";
import {
  gatewayAssemblyOutputAllocation,
  selectGatewayPromptAssembly,
} from "./chat-prompt-budget.js";
import {
  Gateway,
  type GatewayConfig,
  type GatewayRequest,
} from "@oscharko-dev/keiko-model-gateway";
import { countGatewayPromptTokens } from "@oscharko-dev/keiko-model-gateway/internal/prompt-token-accounting";
import type {
  ContextProfile,
  ConversationDocumentContextWire,
} from "@oscharko-dev/keiko-contracts";
import {
  DEFAULT_CONTEXT_PROFILE,
  deriveContextProfile,
  deriveContextProfileFromCapability,
  estimateTokensForSegments,
} from "@oscharko-dev/keiko-contracts/runtime/context-engineering";
import {
  CONVERSATION_SYSTEM_PROMPT,
  composeConversationPrompt,
  renderConversationDocumentContextBlock,
} from "./conversation-prompt.js";
import type {
  ChatToolExchange,
  ConversationMemoryContextEntryWire,
  ConversationMemoryResultWire,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  withGatewayConversationImages,
  type GatewayConversationMessage,
} from "./conversation-gateway.js";

const CHAT_MODEL = "example-chat-model";
const PROJECT_PATH = "/repo";
const NOW = 1_700_000_000_000;

const RECORDED_UNKNOWN_WRITE: ChatToolExchange = {
  call: {
    id: "recorded-call",
    name: "jira_comment",
    arguments: { issueKey: "SYN-1", body: "Synthetic stored action. ".repeat(80) },
  },
  mutationOutcome: "unknown",
};

function protectedObservationInput(): Parameters<typeof selectGatewayPromptAssembly>[0] {
  const { store, chatId } = createStore();
  seedHistory(
    chatId,
    store,
    Array.from({ length: 40 }, () => "Earlier context. ".repeat(50)),
  );
  return {
    historyPrefix: store.listMessages(chatId),
    historyTurnCount: 40,
    request: {
      content: "Explain the recorded action outcome; do not perform another action.",
      discussionMode: undefined,
      toolExchanges: [RECORDED_UNKNOWN_WRITE],
    },
    profile: deriveContextProfile({
      maxInputTokens: 2048,
      reservedOutputTokens: 256,
      safetyMarginTokens: 64,
    }),
    memoryEntries: [],
    documentContext: [],
    redactionSecrets: [],
    proactiveCompaction: true,
  };
}

it("protects complete current tool observations inside the context budget while compacting history", () => {
  const input = protectedObservationInput();
  const result = selectGatewayPromptAssembly(input);
  expect(result?.compaction).toBeDefined();
  if (result === undefined) throw new Error("Missing bounded observation assembly");
  expect(result.messages.filter((message) => message.role === "tool")).toHaveLength(1);
  expect(result.messages.at(-2)?.toolCalls).toEqual([RECORDED_UNKNOWN_WRITE.call]);
  expect(result.messages.at(-1)?.toolCallId).toBe(RECORDED_UNKNOWN_WRITE.call.id);
  expect(JSON.parse(result.messages.at(-1)?.content ?? "null")).toMatchObject({
    mutationOutcome: "unknown",
  });
  expect(
    countGatewayPromptTokens({ messages: result.messages }, input.profile.tokenAccounting),
  ).toBeLessThanOrEqual(
    input.profile.maxInputTokens -
      input.profile.safetyMarginTokens -
      (result.maxOutputTokens ?? input.profile.reservedOutputTokens),
  );
});

it("refuses an oversized current observation instead of omitting or splitting the pair", () => {
  const input = protectedObservationInput();
  const exchange = {
    ...RECORDED_UNKNOWN_WRITE,
    call: {
      ...RECORDED_UNKNOWN_WRITE.call,
      arguments: { body: "Synthetic observation. ".repeat(10_000) },
    },
  };
  expect(
    selectGatewayPromptAssembly({
      ...input,
      request: { ...input.request, toolExchanges: [exchange] },
    }),
  ).toBeUndefined();
  expect(
    selectGatewayPromptAssembly({ ...input, request: { ...input.request, toolExchanges: [] } }),
  ).toBeDefined();
});

it("attaches images to the latest human request when recorded tool observations follow it", () => {
  const messages: GatewayConversationMessage[] = [
    { role: "user", content: "Earlier human request" },
    { role: "assistant", content: "Earlier answer" },
    { role: "user", content: "Current human request" },
    { role: "assistant", content: "", toolCalls: [RECORDED_UNKNOWN_WRITE.call] },
    { role: "tool", toolCallId: RECORDED_UNKNOWN_WRITE.call.id, content: "Unknown remote effect" },
  ];
  const image = {
    type: "image_url" as const,
    image_url: { url: "data:image/png;base64,c3ludGhldGlj" },
  };
  const projected = withGatewayConversationImages(messages, [image]);
  expect(projected[2]?.contentParts).toEqual([
    { type: "text", text: "Current human request" },
    image,
  ]);
  expect(projected[0]?.contentParts).toBeUndefined();
  expect(projected.slice(-2)).toEqual(messages.slice(-2));
});

function customModelConfig(modelId = CHAT_MODEL): GatewayConfig {
  return {
    providers: [
      {
        modelId,
        baseUrl: "https://provider.example/v1",
        apiKey: "test-config-secret-value-1234567890",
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

function emptyEvidenceStore(): UiHandlerDeps["evidenceStore"] {
  return { put: () => "", list: () => [], get: () => undefined, delete: () => undefined };
}

function createDeps(
  store: UiStore,
  contextProfile: ContextProfile | undefined,
  overrides: Partial<UiHandlerDeps> = {},
): UiHandlerDeps {
  return {
    config: customModelConfig(CHAT_MODEL),
    configPresent: true,
    evidenceStore: emptyEvidenceStore(),
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    store,
    contextProfile,
    ...overrides,
  };
}

function createStore(): { readonly store: UiStore; readonly chatId: string } {
  const root = mkdtempSync(join(tmpdir(), "keiko-chat-assembly-"));
  mkdirSync(root, { recursive: true });
  const store = withMemoryAllowed(createInMemoryUiStore());
  store.createProject(root, "repo");
  const chat = store.createChat(root, "Prompt budget", CHAT_MODEL);
  return { store, chatId: chat.id };
}

type SeedMessage = Parameters<UiStore["createMessage"]>[0];

function createMessage(
  chatId: string,
  role: SeedMessage["role"],
  content: string,
  timestamp: number,
): SeedMessage {
  return {
    chatId,
    role,
    content,
    timestamp,
    runId: undefined,
    workflowId: undefined,
    workflowStatus: undefined,
    shortResult: undefined,
    taskType: undefined,
  };
}

function seedHistory(chatId: string, store: UiStore, turns: readonly string[]): void {
  turns.forEach((content, index) => {
    const role = index % 2 === 0 ? "user" : "assistant";
    store.createMessage(createMessage(chatId, role, content, NOW + index));
  });
}

function gatewayTurnSnapshot(store: UiStore, chatId: string): GatewayTurnSnapshot {
  const history = store.listMessages(chatId);
  const currentUser = history.at(-1);
  if (currentUser?.role !== "user") throw new Error("expected current user fixture");
  return { history, currentUserMessageId: currentUser.id };
}

function makeDocument(
  id: string,
  displayName: string,
  text: string,
): ConversationDocumentContextWire {
  const extractedBytes = Buffer.byteLength(text, "utf8");
  return {
    id,
    displayName,
    mimeType: "text/plain",
    sizeBytes: extractedBytes,
    extractedBytes,
    truncated: false,
    text,
  };
}

function makeMemoryEntry(id: string, bodyExcerpt: string): ConversationMemoryContextEntryWire {
  return {
    memoryId: id,
    bodyExcerpt,
    inclusionReason: "semantic similarity to query",
    sourceKind: "explicit-user-instruction",
    sensitivity: "public",
    confidence: 0.91,
    status: "accepted",
    capturedAt: NOW,
  };
}

function renderMemoryText(entries: readonly ConversationMemoryContextEntryWire[]): string {
  return [
    "# Relevant memories",
    ...entries.map((entry) => `- (${entry.inclusionReason}) ${entry.bodyExcerpt}`),
  ].join("\n");
}

function makeMemoryResult(
  entries: readonly ConversationMemoryContextEntryWire[],
): ConversationMemoryResultWire {
  const text = entries.length === 0 ? "" : renderMemoryText(entries);
  return {
    context: {
      enabled: true,
      text,
      memories: entries,
      budget: {
        tokens: estimateTokensForSegments(text.length === 0 ? [] : [text]),
        used: estimateTokensForSegments(text.length === 0 ? [] : [text]),
      },
    },
    actions: [],
  };
}

function makeRequest(
  chatId: string,
  content: string,
  overrides: Partial<SendDesktopChatRequest> = {},
): SendDesktopChatRequest {
  return {
    chatId,
    projectPath: PROJECT_PATH,
    content,
    modelId: CHAT_MODEL,
    documentContext: [],
    attachments: [],
    memory: undefined,
    discussionMode: undefined,
    ...overrides,
  };
}

describe("buildGatewayAssembly", () => {
  it("skips the second history scan when a Git description consumes no rehydrated context", () => {
    const { store, chatId } = createStore();
    seedHistory(
      chatId,
      store,
      Array.from({ length: 40 }, () => "Earlier planning discussion. ".repeat(80)),
    );
    const current = store.createMessage(
      createMessage(chatId, "user", "Describe the current changes.", NOW + 100),
    );
    const handlers = createDeps(
      store,
      deriveContextProfile({
        maxInputTokens: 4096,
        reservedOutputTokens: 1024,
        safetyMarginTokens: 128,
      }),
    );
    const visit = vi.spyOn(store, "visitGatewayMessageUnits");
    const snapshot = captureGatewayTurnSnapshot(
      handlers,
      makeRequest(chatId, current.content),
      current,
      "corr-description-no-recall",
      false,
    );
    expect(snapshot.earlierCompaction).toBeDefined();
    expect(snapshot.rehydratedContext).toBeUndefined();
    expect(visit).toHaveBeenCalledTimes(1);
    store.close();
  });

  // The recorded Mac run: the recalled first statement stood below the summary that held the
  // correction, under the words "later corrections supersede".
  it("places what it recalls from older turns ahead of the continuity summary", () => {
    const { store, chatId } = createStore();
    seedHistory(chatId, store, [
      "Merke: Die Anlieferung läuft über das Tor TOR-MP9A.",
      ...Array.from({ length: 40 }, () => "Earlier planning discussion. ".repeat(80)),
    ]);
    const current = store.createMessage(
      createMessage(chatId, "user", "Über welches Tor läuft die Anlieferung jetzt?", NOW + 100),
    );
    const handlers = createDeps(
      store,
      deriveContextProfile({
        maxInputTokens: 4096,
        reservedOutputTokens: 1024,
        safetyMarginTokens: 128,
      }),
    );
    const snapshot = captureGatewayTurnSnapshot(
      handlers,
      makeRequest(chatId, current.content),
      current,
    );
    expect(snapshot.rehydratedContext).toContain("TOR-MP9A");

    const assembly = buildGatewayAssembly(
      handlers,
      makeRequest(chatId, current.content),
      makeMemoryResult([]),
      CHAT_MODEL,
      snapshot,
    );

    const system = assembly.messages
      .filter((message) => message.role === "system")
      .map((message) => message.content)
      .join("\n");
    expect(system).toContain("[Generated conversation continuity summary");
    expect(system.indexOf("TOR-MP9A")).toBeGreaterThanOrEqual(0);
    expect(system.indexOf("TOR-MP9A")).toBeLessThan(
      system.indexOf("[Generated conversation continuity summary"),
    );
    store.close();
  });

  it("keeps a budget-safe fact beyond the former 48-message read boundary", () => {
    const { store, chatId } = createStore();
    seedHistory(
      chatId,
      store,
      Array.from({ length: 60 }, (_, index) =>
        index === 0 ? "Das Budget beträgt 75000 EUR." : `Planning turn ${String(index)}.`,
      ),
    );
    const current = store.createMessage(
      createMessage(chatId, "user", "Welche Budgetgrenze gilt?", NOW + 100),
    );
    const deps = createDeps(store, DEFAULT_CONTEXT_PROFILE);
    const request = makeRequest(chatId, current.content);
    const snapshot = captureGatewayTurnSnapshot(deps, request, current);
    const assembly = buildGatewayAssembly(
      deps,
      request,
      makeMemoryResult([]),
      CHAT_MODEL,
      snapshot,
    );
    expect(assembly.messages.map((message) => message.content).join("\n")).toContain("75000 EUR");
    expect(assembly.compaction).toBeUndefined();
    store.close();
  });

  it("keeps the final prompt within the effective budget after trimming memory, docs, and history", () => {
    const { store, chatId } = createStore();
    seedHistory(chatId, store, ["history turn 0 " + "x".repeat(24)]);
    store.createMessage(
      createMessage(chatId, "user", "What should we keep from the current plan?", NOW + 99),
    );

    const profile = deriveContextProfile({
      maxInputTokens: 1600,
      reservedOutputTokens: 0,
      safetyMarginTokens: 0,
    });
    const deps = createDeps(store, profile);
    const memory = makeMemoryResult([
      makeMemoryEntry("mem-1", "memory-one " + "m".repeat(64)),
      makeMemoryEntry("mem-2", "memory-two " + "m".repeat(4000)),
      makeMemoryEntry("mem-3", "memory-three " + "m".repeat(4000)),
    ]);
    const request = makeRequest(chatId, "Summarise the current plan.", {
      documentContext: [
        makeDocument("doc-1", "spec-a.txt", "document-one " + "d".repeat(64)),
        makeDocument("doc-2", "spec-b.txt", "document-two " + "d".repeat(1200)),
      ],
    });

    const outcome = buildGatewayAssembly(
      deps,
      request,
      memory,
      CHAT_MODEL,
      gatewayTurnSnapshot(store, chatId),
    );
    const totalTokens = countGatewayPromptTokens(
      { messages: outcome.messages },
      profile.tokenAccounting,
    );
    const latestUserTurn = outcome.messages.at(-1)?.content ?? "";

    expect(totalTokens).toBeLessThanOrEqual(profile.effectiveInputBudget);
    expect(outcome.diagnostics.totalEstimatedTokens).toBe(totalTokens);
    expect(outcome.diagnostics.totalEstimatedTokens).toBeLessThanOrEqual(
      profile.effectiveInputBudget,
    );
    expect(outcome.diagnostics.lanes.some((lane) => lane.laneId === "working-memory")).toBe(true);
    expect(outcome.diagnostics.lanes.some((lane) => lane.laneId === "repo-evidence")).toBe(true);
    expect(
      outcome.diagnostics.lanes.find((lane) => lane.laneId === "working-memory")?.excludedItems,
    ).toBeGreaterThan(0);
    expect(
      outcome.diagnostics.lanes.find((lane) => lane.laneId === "repo-evidence")?.excludedItems,
    ).toBeGreaterThan(0);
    expect(
      outcome.diagnostics.lanes.find((lane) => lane.laneId === "working-memory")?.compactionReason,
    ).toBe("budget");
    expect(
      outcome.diagnostics.lanes.find((lane) => lane.laneId === "repo-evidence")?.compactionReason,
    ).toBe("budget");
    expect(
      outcome.diagnostics.lanes.reduce((sum, lane) => sum + lane.estimatedTokens, 0),
    ).toBeLessThanOrEqual(profile.effectiveInputBudget);
    expect(latestUserTurn.match(/Included memory context:/g) ?? []).toHaveLength(1);
    expect(latestUserTurn).toContain("# Relevant memories");
    // #4698 review: the answer's memory result is what the prompt carries, never a trimmed entry.
    const carried = outcome.memory.context.memories.map(({ memoryId }) => memoryId);
    expect(carried.length).toBeLessThan(memory.context.memories.length);
    expect(carried.length).toBeGreaterThan(0);
    for (const entry of memory.context.memories) {
      expect(latestUserTurn.includes(entry.bodyExcerpt)).toBe(carried.includes(entry.memoryId));
    }
  });

  it("summarizes a single oversized prior history turn instead of failing the current prompt", () => {
    const { store, chatId } = createStore();
    seedHistory(chatId, store, [`Fact: prior branch decision ${"x".repeat(80_000)}`]);
    store.createMessage(createMessage(chatId, "user", "Keep the current request exact.", NOW + 99));

    const profile = deriveContextProfile({
      maxInputTokens: 1_000,
      reservedOutputTokens: 0,
      safetyMarginTokens: 0,
    });
    const deps = createDeps(store, profile);
    const request = makeRequest(chatId, "Keep the current request exact.");

    const outcome = buildGatewayAssembly(
      deps,
      request,
      makeMemoryResult([]),
      CHAT_MODEL,
      gatewayTurnSnapshot(store, chatId),
    );
    const totalTokens = countGatewayPromptTokens(
      { messages: outcome.messages },
      profile.tokenAccounting,
    );
    const historyLane = outcome.diagnostics.lanes.find((lane) => lane.laneId === "history-summary");
    const promptLaneTokens = outcome.diagnostics.lanes
      .filter((lane) => lane.laneId !== "verification-evidence")
      .reduce((sum, lane) => sum + lane.estimatedTokens, 0);

    expect(outcome.compaction?.itemsBefore).toBe(1);
    expect(totalTokens).toBeLessThanOrEqual(profile.effectiveInputBudget);
    expect(historyLane?.estimatedTokens).toBeGreaterThan(0);
    expect(historyLane?.includedItems).toBe(1);
    expect(historyLane?.excludedItems).toBe(1);
    expect(promptLaneTokens).toBe(outcome.diagnostics.totalEstimatedTokens);
    expect(outcome.messages.at(-1)?.content).toBe("Keep the current request exact.");
    expect(outcome.messages.map((message) => message.content).join("\n")).not.toContain(
      "x".repeat(1_000),
    );
  });

  it("attributes the embedded compaction summary's tokens to history-summary, not system-contract", () => {
    const { store, chatId } = createStore();
    seedHistory(chatId, store, [
      `Fact: prior branch decision ${"x".repeat(80_000)}`,
      "recent turn one",
      "recent turn two",
    ]);
    store.createMessage(createMessage(chatId, "user", "Keep the current request exact.", NOW + 99));

    const profile = deriveContextProfile({
      maxInputTokens: 1_400,
      reservedOutputTokens: 0,
      safetyMarginTokens: 0,
      tokenAccounting: {
        source: "calibrated",
        counterId: "chat-assembly-compacted-lane-split-fixture-v1",
        scaleMilli: 1_200,
        offsetTokens: 1,
      },
    });
    const deps = createDeps(store, profile);
    const request = makeRequest(chatId, "Keep the current request exact.");

    const outcome = buildGatewayAssembly(
      deps,
      request,
      makeMemoryResult([]),
      CHAT_MODEL,
      gatewayTurnSnapshot(store, chatId),
    );
    const tokenAccounting = outcome.diagnostics.profile.tokenAccounting;
    const systemLane = outcome.diagnostics.lanes.find((lane) => lane.laneId === "system-contract");
    const historyLane = outcome.diagnostics.lanes.find((lane) => lane.laneId === "history-summary");
    const retainedTurns = outcome.messages.slice(1, -1);
    const retainedTurnsTokens = countGatewayPromptTokens(
      { messages: retainedTurns },
      tokenAccounting,
    );
    const laneTokenSum = outcome.diagnostics.lanes.reduce(
      (sum, lane) => sum + lane.estimatedTokens,
      0,
    );

    expect(outcome.compaction).toBeDefined();
    expect(retainedTurns.length).toBeGreaterThan(0);
    expect(systemLane?.estimatedTokens).toBe(
      countGatewayPromptTokens(
        { messages: [{ role: "system", content: CONVERSATION_SYSTEM_PROMPT }] },
        tokenAccounting,
      ),
    );
    expect(historyLane?.includedItems).toBe(retainedTurns.length + 1);
    expect(historyLane?.estimatedTokens).toBeGreaterThan(retainedTurnsTokens);
    expect(laneTokenSum).toBe(outcome.diagnostics.totalEstimatedTokens);
  });

  it("keeps a simple prompt unchanged while exposing allocator lane diagnostics", () => {
    const { store, chatId } = createStore();
    store.createMessage(createMessage(chatId, "user", "Simple prompt", NOW + 99));

    const deps = createDeps(store, DEFAULT_CONTEXT_PROFILE);
    const memory = makeMemoryResult([]);
    const request = makeRequest(chatId, "Simple prompt");

    const outcome = buildGatewayAssembly(
      deps,
      request,
      memory,
      CHAT_MODEL,
      gatewayTurnSnapshot(store, chatId),
    );

    expect(outcome.messages.at(-1)?.content).toBe("Simple prompt");
    expect(outcome.diagnostics.lanes.map((lane) => lane.laneId)).toEqual([
      "system-contract",
      "user-task",
      "repo-evidence",
      "working-memory",
      "history-summary",
      "verification-evidence",
    ]);
    expect(
      outcome.diagnostics.lanes.find((lane) => lane.laneId === "system-contract")?.includedItems,
    ).toBe(1);
    expect(
      outcome.diagnostics.lanes.find((lane) => lane.laneId === "user-task")?.includedItems,
    ).toBe(1);
  });

  it("reports calibrated token accounting in prompt diagnostics", () => {
    const { store, chatId } = createStore();
    seedHistory(chatId, store, ["prior chat context"]);
    store.createMessage(createMessage(chatId, "user", "Calibrated prompt", NOW + 99));

    const profile = deriveContextProfile({
      maxInputTokens: 8_000,
      reservedOutputTokens: 0,
      safetyMarginTokens: 0,
      tokenAccounting: {
        source: "calibrated",
        counterId: "chat-assembly-calibrated-fixture-v1",
        scaleMilli: 1_200,
        offsetTokens: 1,
      },
    });
    const deps = createDeps(store, profile);
    const memory = makeMemoryResult([makeMemoryEntry("mem-1", "memory accounting fixture")]);
    const request = makeRequest(chatId, "Calibrated prompt", {
      documentContext: [makeDocument("doc-1", "doc.txt", "document accounting fixture")],
    });

    const outcome = buildGatewayAssembly(
      deps,
      request,
      memory,
      CHAT_MODEL,
      gatewayTurnSnapshot(store, chatId),
    );
    const input = { messages: outcome.messages };
    const calibratedTotal = countGatewayPromptTokens(input, profile.tokenAccounting);
    const fallbackTotal = countGatewayPromptTokens(input);

    expect(outcome.diagnostics.profile.tokenAccounting?.source).toBe("calibrated");
    expect(outcome.diagnostics.profile.tokenAccounting?.counterId).toBe(
      "chat-assembly-calibrated-fixture-v1",
    );
    expect(outcome.diagnostics.totalEstimatedTokens).toBe(calibratedTotal);
    expect(calibratedTotal).toBeGreaterThan(fallbackTotal);
    expect(outcome.diagnostics.totalEstimatedTokens).toBeLessThanOrEqual(
      profile.effectiveInputBudget,
    );
  });

  it("drops whole document entries in order and preserves included content unchanged", () => {
    const { store, chatId } = createStore();
    seedHistory(chatId, store, ["previous user"]);
    store.createMessage(createMessage(chatId, "user", "Document check now", NOW + 99));

    const profile = deriveContextProfile({
      maxInputTokens: 420,
      reservedOutputTokens: 0,
      safetyMarginTokens: 0,
    });
    const deps = createDeps(store, profile);
    const firstDoc = makeDocument("doc-1", "keep.txt", "KEEP-IN-ORDER-" + "k".repeat(50));
    const secondDoc = makeDocument("doc-2", "drop.txt", "DROP-WHOLE-DOC-" + "z".repeat(1800));
    const memory = makeMemoryResult([]);
    const request = makeRequest(chatId, "Review the attached docs.", {
      documentContext: [firstDoc, secondDoc],
    });

    const outcome = buildGatewayAssembly(
      deps,
      request,
      memory,
      CHAT_MODEL,
      gatewayTurnSnapshot(store, chatId),
    );
    const latestUserTurn = outcome.messages.at(-1)?.content ?? "";
    const repoLane = outcome.diagnostics.lanes.find((lane) => lane.laneId === "repo-evidence");

    expect(latestUserTurn).toContain(firstDoc.text);
    expect(latestUserTurn).not.toContain(secondDoc.text);
    expect(repoLane?.includedItems).toBe(1);
    expect(repoLane?.excludedItems).toBe(1);
  });

  it("reserves prompt wrapper overhead before including optional document context", () => {
    const { store, chatId } = createStore();
    store.createMessage(createMessage(chatId, "user", "Wrapper overhead check", NOW + 99));

    const requestText = "Review the attached document.";
    const doc = makeDocument("doc-1", "edge.txt", "EDGE-DOC-" + "e".repeat(600));
    const budgetThatFitsRawLanesButNotWrappedPrompt = estimateTokensForSegments([
      CONVERSATION_SYSTEM_PROMPT,
      requestText,
      renderConversationDocumentContextBlock(doc),
    ]);
    const profile = deriveContextProfile({
      maxInputTokens: budgetThatFitsRawLanesButNotWrappedPrompt,
      reservedOutputTokens: 0,
      safetyMarginTokens: 0,
    });
    const deps = createDeps(store, profile);
    const memory = makeMemoryResult([]);
    const request = makeRequest(chatId, requestText, { documentContext: [doc] });

    const outcome = buildGatewayAssembly(
      deps,
      request,
      memory,
      CHAT_MODEL,
      gatewayTurnSnapshot(store, chatId),
    );
    const latestUserTurn = outcome.messages.at(-1)?.content ?? "";
    const totalTokens = countGatewayPromptTokens(
      { messages: outcome.messages },
      profile.tokenAccounting,
    );
    const repoLane = outcome.diagnostics.lanes.find((lane) => lane.laneId === "repo-evidence");

    expect(totalTokens).toBeLessThanOrEqual(profile.effectiveInputBudget);
    expect(latestUserTurn).not.toContain(doc.text);
    expect(repoLane?.includedItems).toBe(0);
    expect(repoLane?.excludedItems).toBe(1);
    expect(repoLane?.compactionReason).toBe("budget");
  });

  it("counts dropped resurfaced compaction context in working-memory diagnostics", () => {
    const profile = deriveContextProfile({
      maxInputTokens: 500,
      reservedOutputTokens: 0,
      safetyMarginTokens: 0,
    });
    const outcome = selectGatewayPromptAssembly({
      historyPrefix: [],
      historyTurnCount: 0,
      request: { content: "Continue with the current task.", discussionMode: undefined },
      profile,
      memoryEntries: [],
      compactionContextText: "# Persisted compaction context\n" + "c".repeat(4_000),
      documentContext: [],
      redactionSecrets: [],
    });
    expect(outcome).toBeDefined();
    if (outcome === undefined) return;
    const latestUserTurn = outcome.messages.at(-1)?.content ?? "";
    const memoryLane = outcome.diagnostics.lanes.find((lane) => lane.laneId === "working-memory");

    expect(latestUserTurn).not.toContain("Persisted compaction context");
    expect(memoryLane?.includedItems).toBe(0);
    expect(memoryLane?.excludedItems).toBe(1);
    expect(memoryLane?.compactionReason).toBe("budget");
  });

  it("keeps included resurfaced compaction context system-scoped", () => {
    const profile = deriveContextProfile({
      maxInputTokens: 2_000,
      reservedOutputTokens: 0,
      safetyMarginTokens: 0,
    });
    const compactionContextText =
      "# Persisted compaction context\nModel-written continuity summary:\n- structured model-summary evidence";
    const outcome = selectGatewayPromptAssembly({
      historyPrefix: [],
      historyTurnCount: 0,
      request: { content: "Continue with the current task.", discussionMode: undefined },
      profile,
      memoryEntries: [],
      compactionContextText,
      documentContext: [],
      redactionSecrets: [],
    });
    expect(outcome).toBeDefined();
    if (outcome === undefined) return;
    const latestUserTurn = outcome.messages.at(-1)?.content ?? "";
    const systemText = outcome.messages
      .filter((message) => message.role === "system")
      .map((message) => message.content)
      .join("\n");
    const memoryLane = outcome.diagnostics.lanes.find((lane) => lane.laneId === "working-memory");

    expect(latestUserTurn).not.toContain("structured model-summary evidence");
    expect(systemText).toContain("structured model-summary evidence");
    expect(memoryLane?.includedItems).toBe(1);
  });

  it("keeps compaction-only context when the tight budget fits the real system-scoped prompt", () => {
    const requestContent = "Continue.";
    const compactionContextText =
      "# Persisted compaction context\nModel-written continuity summary:\n- " + "c".repeat(80);
    const tightBudget = countGatewayPromptTokens({
      messages: [
        { role: "system", content: CONVERSATION_SYSTEM_PROMPT },
        { role: "system", content: compactionContextText },
        { role: "user", content: requestContent },
      ],
    });
    const profile = deriveContextProfile({
      maxInputTokens: tightBudget,
      reservedOutputTokens: 0,
      safetyMarginTokens: 0,
    });
    const outcome = selectGatewayPromptAssembly({
      historyPrefix: [],
      historyTurnCount: 0,
      request: { content: requestContent, discussionMode: undefined },
      profile,
      memoryEntries: [],
      compactionContextText,
      documentContext: [],
      redactionSecrets: [],
    });

    expect(outcome).toBeDefined();
    if (outcome === undefined) return;
    const latestUserTurn = outcome.messages.at(-1)?.content ?? "";
    const systemText = outcome.messages
      .filter((message) => message.role === "system")
      .map((message) => message.content)
      .join("\n");
    const memoryLane = outcome.diagnostics.lanes.find((lane) => lane.laneId === "working-memory");
    const totalTokens = countGatewayPromptTokens(
      { messages: outcome.messages },
      profile.tokenAccounting,
    );

    expect(latestUserTurn).toBe(requestContent);
    expect(systemText).toContain(compactionContextText);
    expect(memoryLane?.includedItems).toBe(1);
    expect(totalTokens).toBeLessThanOrEqual(profile.effectiveInputBudget);
  });

  it("returns path-free aggregate diagnostics with history, memory, doc, and reserve lanes", () => {
    const { store, chatId } = createStore();
    seedHistory(chatId, store, ["one", "two", "three"]);
    store.createMessage(createMessage(chatId, "user", "Path-free diagnostics", NOW + 99));

    const profile = DEFAULT_CONTEXT_PROFILE;
    const deps = createDeps(store, profile);
    const memory = makeMemoryResult([makeMemoryEntry("mem-1", "memory for diagnostics")]);
    const request = makeRequest(chatId, "Please inspect the inputs.", {
      documentContext: [makeDocument("doc-1", "src/secret-context.txt", "repo evidence")],
    });

    const outcome = buildGatewayAssembly(
      deps,
      request,
      memory,
      CHAT_MODEL,
      gatewayTurnSnapshot(store, chatId),
    );
    const serialized = JSON.stringify(outcome.diagnostics);

    expect(outcome.diagnostics.lanes.map((lane) => lane.laneId)).toEqual(
      expect.arrayContaining([
        "system-contract",
        "user-task",
        "working-memory",
        "repo-evidence",
        "history-summary",
        "verification-evidence",
      ]),
    );
    expect(
      outcome.diagnostics.lanes.find((lane) => lane.laneId === "user-task")?.estimatedTokens,
    ).toBeGreaterThan(0);
    expect(serialized).not.toContain("src/secret-context.txt");
    expect(serialized).not.toContain("memory for diagnostics");
    expect(serialized).not.toContain("repo evidence");
    expect(serialized).not.toContain("/");
  });
});

it("keeps rehydrated continuity in one canonical system frame for Azure and LiteLLM models", () => {
  const outcome = selectGatewayPromptAssembly({
    historyPrefix: [],
    historyTurnCount: 0,
    request: { content: "What is the corrected budget?", discussionMode: undefined },
    profile: DEFAULT_CONTEXT_PROFILE,
    memoryEntries: [],
    documentContext: [],
    redactionSecrets: [],
    continuityContextText: "Reference data only. The corrected budget is 60000 Euro.",
  });
  const systems = outcome?.messages.filter((message) => message.role === "system");
  expect(systems).toHaveLength(1);
  expect(systems?.[0]?.content).toContain(CONVERSATION_SYSTEM_PROMPT);
  expect(systems?.[0]?.content).toContain("corrected budget is 60000");
});

it("keeps cumulative compaction diagnostics valid across paged history capture", () => {
  const { store, chatId } = createStore();
  seedHistory(
    chatId,
    store,
    Array.from(
      { length: 200 },
      (_, i) => `History ${String(i)}: ` + "The documentation is being checked. ".repeat(20),
    ),
  );
  const current = store.createMessage(
    createMessage(chatId, "user", "Continue the discussion.", NOW + 1000),
  );
  const profile = deriveContextProfile({
    maxInputTokens: 4096,
    reservedOutputTokens: 0,
    safetyMarginTokens: 0,
  });
  const deps = createDeps(store, profile);
  const request = makeRequest(chatId, current.content);
  const snapshot = captureGatewayTurnSnapshot(deps, request, current);
  expect(snapshot.earlierCompaction?.itemsBefore).toBeGreaterThan(snapshot.history.length);
  const outcome = buildGatewayAssembly(deps, request, makeMemoryResult([]), CHAT_MODEL, snapshot);
  for (const lane of outcome.diagnostics.lanes) {
    expect(lane.includedItems).toBeGreaterThanOrEqual(0);
    expect(lane.estimatedTokens).toBeGreaterThanOrEqual(0);
  }
  expect(outcome.diagnostics.totalEstimatedTokens).toBe(
    countGatewayPromptTokens({ messages: outcome.messages }, profile.tokenAccounting),
  );
  store.close();
});

it("compacts at ninety percent with headroom while reporting the real deployment budget", () => {
  const { store, chatId } = createStore();
  seedHistory(
    chatId,
    store,
    Array.from({ length: 40 }, () => "We are checking the documentation. ".repeat(20)),
  );
  const input = {
    historyPrefix: store.listMessages(chatId),
    historyTurnCount: 40,
    request: { content: "Continue.", discussionMode: undefined },
    memoryEntries: [],
    documentContext: [],
    redactionSecrets: [],
    proactiveCompaction: true,
  };
  const generous = deriveContextProfile({
    maxInputTokens: 32_000,
    reservedOutputTokens: 0,
    safetyMarginTokens: 0,
  });
  const initial = selectGatewayPromptAssembly({ ...input, profile: generous });
  expect(initial).toBeDefined();
  const tokens = initial?.diagnostics.totalEstimatedTokens ?? 0;
  const belowThreshold = deriveContextProfile({
    maxInputTokens: Math.ceil(tokens / 0.9) + 1,
    reservedOutputTokens: 0,
    safetyMarginTokens: 0,
  });
  expect(
    selectGatewayPromptAssembly({ ...input, profile: belowThreshold })?.compaction,
  ).toBeUndefined();
  const profile = deriveContextProfile({
    maxInputTokens: Math.floor(tokens / 0.9),
    reservedOutputTokens: 0,
    safetyMarginTokens: 0,
  });
  const compacted = selectGatewayPromptAssembly({ ...input, profile });
  expect(compacted?.compaction).toBeDefined();
  expect(compacted?.diagnostics.profile).toEqual(profile);
  expect(compacted?.diagnostics.totalEstimatedTokens).toBeLessThanOrEqual(
    profile.effectiveInputBudget * 0.7,
  );
  expect(compacted?.diagnostics.budgetPressure).not.toBe("high");
});

it.each([
  ["customer-qwen3-coder", 4096, 0],
  ["customer-qwen3-coder", 32000, 2048],
  ["customer-gpt-oss-120b", 4096, 4096],
  ["customer-gpt-oss-120b", 128000, 16384],
  ["customer-mistral", 4096, 0],
  ["customer-mistral", 32000, 32000],
] as const)(
  "admits a short German chat through the real gateway for %s (%s/%s)",
  async (modelId, contextWindow, maxOutputTokens) => {
    const { store, chatId } = createStore();
    seedHistory(chatId, store, ["Hallo, antworte kurz."]);
    const config = customModelConfig(modelId);
    const configured = {
      ...config,
      capabilities: config.capabilities?.map((capability) => ({
        ...capability,
        contextWindow,
        maxOutputTokens,
      })),
    };
    const deps = createDeps(store, undefined, { config: configured });
    const assembly = buildGatewayAssembly(
      deps,
      {
        chatId,
        projectPath: PROJECT_PATH,
        modelId,
        content: "Hallo, antworte kurz.",
        attachments: [],
        documentContext: [],
        memory: undefined,
        discussionMode: undefined,
      },
      {
        context: { enabled: false, text: "", memories: [], budget: { tokens: 0, used: 0 } },
        actions: [],
      },
      modelId,
      gatewayTurnSnapshot(store, chatId),
    );
    let dispatched = 0;
    const gateway = new Gateway(configured, {
      adapter: {
        call: (): Promise<import("@oscharko-dev/keiko-model-gateway").NormalizedResponse> => {
          dispatched += 1;
          return Promise.resolve({
            modelId,
            content: "Hallo!",
            toolCalls: [],
            structuredOutput: null,
            finishReason: "stop",
            usage: {
              requestId: "fixture",
              promptTokens: 1,
              completionTokens: 1,
              latencyMs: 1,
              costClass: "medium",
            },
          });
        },
      },
    });
    const response = await gateway.chat({ modelId, messages: assembly.messages });
    expect(dispatched).toBe(1);
    expect(response.content).toBe("Hallo!");
  },
);

function adaptedFixtureProfile(
  capability: NonNullable<ReturnType<typeof customModelConfig>["capabilities"]>[number],
  proactiveCompaction: boolean,
): ReturnType<typeof deriveContextProfile> {
  return proactiveCompaction
    ? deriveContextProfile({
        maxInputTokens: 30000,
        reservedOutputTokens: 18000,
        safetyMarginTokens: 1000,
      })
    : deriveContextProfileFromCapability({
        ...capability,
        contextWindow: 30_000,
        maxOutputTokens: 0,
      });
}

it.each([false, true])(
  "dispatches an adapted large prompt with its actual output cap (proactive=%s)",
  async (proactiveCompaction) => {
    const config = customModelConfig();
    const capability = config.capabilities?.[0];
    if (capability === undefined) throw new Error("Missing fixture model");
    const profile = adaptedFixtureProfile(capability, proactiveCompaction);
    const content = "x".repeat(proactiveCompaction ? 55000 : 95000);
    const requiredTokens = countGatewayPromptTokens({
      messages: [
        { role: "system", content: CONVERSATION_SYSTEM_PROMPT },
        { role: "user", content },
      ],
    });
    expect(requiredTokens).toBeGreaterThan(profile.effectiveInputBudget);
    expect(requiredTokens).toBeLessThan(profile.maxInputTokens - profile.safetyMarginTokens);
    const assembly = selectGatewayPromptAssembly({
      proactiveCompaction,
      historyPrefix: proactiveCompaction
        ? [
            {
              ...createMessage("fixture", "user", "Prior discussion. ".repeat(2000), NOW),
              id: "prior-user",
            },
            {
              ...createMessage("fixture", "assistant", "Acknowledged.", NOW + 1),
              id: "prior-assistant",
            },
          ]
        : [],
      historyTurnCount: proactiveCompaction ? 2 : 0,
      request: { content, discussionMode: undefined },
      profile,
      memoryEntries: [],
      documentContext: [],
      redactionSecrets: [],
    });
    expect(assembly).toBeDefined();
    if (assembly === undefined) return;
    expect(assembly.messages.at(-1)?.content).toBe(content);
    expect(assembly.diagnostics.profile.reservedOutputTokens).toBeGreaterThan(0);
    expect(assembly.diagnostics.profile.reservedOutputTokens).toBeLessThan(
      profile.reservedOutputTokens,
    );
    expect(
      countGatewayPromptTokens({ messages: assembly.messages }) +
        assembly.diagnostics.profile.reservedOutputTokens +
        profile.safetyMarginTokens,
    ).toBeLessThanOrEqual(profile.maxInputTokens);
    const cap = assembly.diagnostics.profile.reservedOutputTokens;
    expect(gatewayAssemblyOutputAllocation(assembly)).toEqual({ maxOutputTokens: cap });
    if (proactiveCompaction) expect(assembly.compaction).toBeDefined();
    const requests: GatewayRequest[] = [];
    const gateway = new Gateway(
      { ...config, capabilities: [{ ...capability, contextWindow: 30000, maxOutputTokens: 0 }] },
      {
        adapter: {
          call: (
            request,
          ): Promise<import("@oscharko-dev/keiko-model-gateway").NormalizedResponse> => {
            requests.push(request);
            return Promise.resolve({
              modelId: CHAT_MODEL,
              content: "Accepted.",
              toolCalls: [],
              structuredOutput: null,
              finishReason: "stop",
              usage: {
                requestId: "fixture",
                promptTokens: 1,
                completionTokens: 1,
                latencyMs: 1,
                costClass: "medium",
              },
            });
          },
        },
      },
    );
    await gateway.chat({
      modelId: CHAT_MODEL,
      messages: assembly.messages,
      ...gatewayAssemblyOutputAllocation(assembly),
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.maxOutputTokens).toBe(cap);
  },
);

it("restores the original output reserve when the winning lane drops oversized documents", () => {
  const profile = deriveContextProfile({
    maxInputTokens: 32000,
    reservedOutputTokens: 8000,
    safetyMarginTokens: 1000,
  });
  let low = 0;
  let high = 70000;
  const documents = (size: number): ConversationDocumentContextWire[] => [
    makeDocument("first", "first.txt", "a".repeat(size)),
    makeDocument("second", "second.txt", "b".repeat(size)),
  ];
  const required = (size: number): number =>
    countGatewayPromptTokens({
      messages: [
        { role: "system", content: CONVERSATION_SYSTEM_PROMPT },
        {
          role: "user",
          content: composeConversationPrompt(
            "Use the available documents.",
            documents(size),
            undefined,
            undefined,
          ),
        },
      ],
    });
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (required(mid) <= profile.maxInputTokens - profile.safetyMarginTokens - 1074) low = mid;
    else high = mid - 1;
  }
  expect(required(low)).toBeGreaterThan(profile.effectiveInputBudget);
  const assembly = selectGatewayPromptAssembly({
    historyPrefix: [
      {
        ...createMessage("fixture", "user", "Prior question. ".repeat(500), NOW),
        id: "prior-user",
      },
      {
        ...createMessage("fixture", "assistant", "Earlier answer", NOW + 1),
        id: "prior-assistant",
      },
    ],
    historyTurnCount: 2,
    request: { content: "Use the available documents.", discussionMode: undefined },
    profile,
    memoryEntries: [],
    documentContext: documents(low),
    redactionSecrets: [],
  });
  if (assembly === undefined) throw new TypeError("Missing winning lane");
  expect(assembly.diagnostics.totalEstimatedTokens).toBeLessThan(profile.effectiveInputBudget);
  expect(
    assembly.diagnostics.lanes.find((lane) => lane.laneId === "repo-evidence")?.excludedItems,
  ).toBeGreaterThan(0);
  expect(gatewayAssemblyOutputAllocation(assembly)).toEqual({});
  expect(assembly.diagnostics.profile.reservedOutputTokens).toBe(profile.reservedOutputTokens);
});

it("does not convert a normal conversation reserve into a provider output cap", () => {
  const assembly = selectGatewayPromptAssembly({
    historyPrefix: [],
    historyTurnCount: 0,
    request: { content: "Write the complete implementation.", discussionMode: undefined },
    profile: deriveContextProfile({
      maxInputTokens: 128_000,
      reservedOutputTokens: 8_000,
      safetyMarginTokens: 4_000,
    }),
    memoryEntries: [],
    documentContext: [],
    redactionSecrets: [],
  });
  expect(assembly).toBeDefined();
  if (assembly === undefined) throw new TypeError("Missing assembly");
  expect(gatewayAssemblyOutputAllocation(assembly)).toEqual({});
});

it("reduces optional document context before sacrificing a usable answer budget", () => {
  const profile = deriveContextProfile({
    maxInputTokens: 4096,
    reservedOutputTokens: 1024,
    safetyMarginTokens: 128,
  });
  const content = "x".repeat(6_000);
  const assembly = selectGatewayPromptAssembly({
    historyPrefix: [],
    historyTurnCount: 0,
    request: { content, discussionMode: undefined },
    profile,
    memoryEntries: [],
    documentContext: [makeDocument("large-attachment", "reference.txt", "y".repeat(4_800))],
    redactionSecrets: [],
  });
  expect(assembly).toBeDefined();
  if (assembly === undefined) throw new TypeError("Missing assembly");
  expect(assembly.diagnostics.profile.reservedOutputTokens).toBeGreaterThanOrEqual(1024);
  expect(assembly.messages.at(-1)?.content).toContain(content);
});

it("prepares a compact execution prompt without replacing the persisted original", async () => {
  const { store, chatId } = createStore();
  const original =
    "Arbeitsauftrag für Projekt Linden. ".repeat(900) + "Budget korrigiert: 60.000 EUR.";
  const user = store.createMessage(createMessage(chatId, "user", original, NOW));
  const deps = createDeps(
    store,
    deriveContextProfile({
      maxInputTokens: 4096,
      reservedOutputTokens: 1024,
      safetyMarginTokens: 128,
    }),
    {
      modelPortFactory: (): NonNullable<ReturnType<UiHandlerDeps["modelPortFactory"]>> => ({
        call: () =>
          Promise.resolve({
            modelId: CHAT_MODEL,
            content: "Auftrag: Projekt Linden. Budget: 60.000 EUR.",
            finishReason: "stop",
            toolCalls: [],
            structuredOutput: null,
            usage: {
              requestId: "compaction",
              promptTokens: 1,
              completionTokens: 1,
              latencyMs: 1,
              costClass: "low",
            },
          }),
      }),
    },
  );
  const request = makeRequest(chatId, original);
  const execution = await prepareDesktopChatPrompt(
    deps,
    request,
    CHAT_MODEL,
    { gatewayConfigGeneration: undefined },
    new AbortController().signal,
    "corr-current-prompt",
  );
  expect(execution.content).toContain("60.000 EUR");
  expect(execution.content.length).toBeLessThan(original.length);
  expect(store.listMessages(chatId).find((message) => message.id === user.id)?.content).toBe(
    original,
  );
  const assembly = buildGatewayAssembly(
    deps,
    execution,
    makeMemoryResult([]),
    CHAT_MODEL,
    captureGatewayTurnSnapshot(deps, request, user),
  );
  expect(assembly.messages.at(-1)?.content).toBe(execution.content);
});

it("refuses an oversized protected skill before any prompt-compaction model call", async () => {
  const { store, chatId } = createStore();
  const body = "Check this synthetic boundary. ".repeat(2000);
  const skill = store.markdownSkills.import({
    fileName: "method.md",
    contentBase64: Buffer.from(body).toString("base64"),
  });
  store.markdownSkills.select(chatId, skill, 0);
  const content = "Long current task. ".repeat(2000);
  const user = store.createMessage(createMessage(chatId, "user", content, NOW));
  const call = vi.fn(() => Promise.reject(new Error("Must not dispatch")));
  const deps = createDeps(
    store,
    deriveContextProfile({
      maxInputTokens: 4096,
      reservedOutputTokens: 1024,
      safetyMarginTokens: 128,
    }),
    { modelPortFactory: () => ({ call }) },
  );
  await expect(
    prepareDesktopChatPrompt(
      deps,
      makeRequest(chatId, content),
      CHAT_MODEL,
      { gatewayConfigGeneration: undefined },
      new AbortController().signal,
      "skill-overflow",
      { userMessageId: user.id },
    ),
  ).rejects.toThrow(/Shorten or deselect/u);
  expect(call).not.toHaveBeenCalled();
  store.close();
});

it("reprojects current and retained document text through the current credential floor (#4157)", () => {
  const { store, chatId } = createStore();
  const secret = "synthetic-configured-document-credential";
  const document = makeDocument("retained-doc", "sample.md", `Release cobalt-lantern. ${secret}`);
  try {
    const historical = store.createMessage({
      ...createMessage(chatId, "user", "Read this document", NOW),
      documentContext: [document],
    });
    const result = selectGatewayPromptAssembly({
      historyPrefix: [historical],
      historyTurnCount: 1,
      request: { content: "What is the release identifier?", discussionMode: undefined },
      profile: DEFAULT_CONTEXT_PROFILE,
      memoryEntries: [],
      documentContext: [document],
      redactionSecrets: [secret],
      contentRedaction: "preserve",
    });
    expect(result).toBeDefined();
    expect(JSON.stringify(result?.messages)).toContain("cobalt-lantern");
    expect(JSON.stringify(result?.messages)).not.toContain(secret);
    expect(historical.documentContext?.[0]?.text).toContain(secret);
  } finally {
    store.close();
  }
});
