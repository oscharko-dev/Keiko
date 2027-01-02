import { chatTurnEndAnswerFingerprint } from "@oscharko-dev/keiko-contracts/bff-wire";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONTEXT_ENGINEERING_SCHEMA_VERSION,
  countContextTokens,
  deriveContextProfile,
} from "@oscharko-dev/keiko-contracts/runtime/context-engineering";
import { createInMemoryUiStore, type ChatMessage, type UiStore } from "./store/index.js";
import { usableGatewayMessages } from "./conversation-gateway.js";
import { captureChatHistory, checkpointFitsProfile } from "./chat-history-snapshot.js";
import { rehydrateChatHistory } from "./chat-history-rehydration.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";

const stores: UiStore[] = [];

const paths: string[] = [];
afterEach(() => {
  resetServerLogger();
  for (const store of stores.splice(0)) store.close();
  for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true });
});

function fixture(): {
  store: UiStore;
  chatId: string;
  add: (role: "user" | "assistant", content: string) => ChatMessage;
} {
  const store = createInMemoryUiStore();
  stores.push(store);
  const path = mkdtempSync(join(tmpdir(), "keiko-history-"));
  paths.push(path);
  store.createProject(path, "History fixture");
  const chatId = store.createChat(path, "Continuity fixture", "fixture").id;
  let timestamp = 1_700_000_000_000;
  return {
    store,
    chatId,
    add: (role, content) =>
      store.createMessage({
        chatId,
        role,
        content,
        timestamp: timestamp++,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      }),
  };
}

it("records only the count of omitted source calls when capturing history", () => {
  const { store, chatId, add } = fixture();
  const sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level: "info" }));
  const user = add("user", "Look up a fact.");
  const call = { id: "read-id", name: "knowledge_documents", arguments: { query: "canary body" } };
  store.updateChatToolTranscript(user.id, { kind: "started", call }, "capture-turn");
  add("assistant", "The visible answer.");
  captureChatHistory(store, chatId, "", profile(4096), [], undefined, {
    correlationId: "capture-turn",
  });
  const event = sink.events.find((entry) => entry.op === "chat.continuity.capture");
  expect(event?.extra?.omittedReadCount).toBe(1);
  expect(event?.correlationId).toBe("capture-turn");
  expectActivityLogProof("chat.continuity.capture.line", formatActivityLogProofLine(event ?? {}));
  expect(JSON.stringify(event)).not.toContain("canary body");
});

function profile(tokens: number): ReturnType<typeof deriveContextProfile> {
  return deriveContextProfile({
    maxInputTokens: tokens,
    reservedOutputTokens: 0,
    safetyMarginTokens: 0,
  });
}

describe("paged conversation continuity", () => {
  it.each([32_000, 128_000])(
    "re-expands a grounded checkpoint to the full %i-token verbatim tail even when history still overflows",
    (window) => {
      const { store, chatId, add } = fixture();
      for (let index = 0; index < 240; index += 1) {
        add("user", `Question ${String(index)}: ${"Long conversation reference. ".repeat(100)}`);
        add("assistant", `Answer ${String(index)}: ${"Detailed reference response. ".repeat(100)}`);
      }
      const current = add("user", "Continue with the complete conversation.");
      const plainProfile = profile(window);
      const plain = captureChatHistory(store, chatId, current.id, plainProfile, []);
      expect(plain.earlierCompaction).toBeDefined();
      const grounded = captureChatHistory(
        store,
        chatId,
        current.id,
        profile(8000),
        [],
        plain.earlierCompaction,
      );
      expect(grounded.earlierCompaction?.conversationCoverage?.contextWindowTokens).toBe(8000);
      expect(grounded.history.length).toBeLessThan(plain.history.length);
      const restored = captureChatHistory(
        store,
        chatId,
        current.id,
        plainProfile,
        [],
        grounded.earlierCompaction,
      );
      expect(restored.history.map((message) => message.id)).toEqual(
        plain.history.map((message) => message.id),
      );
      const repeated = captureChatHistory(
        store,
        chatId,
        current.id,
        plainProfile,
        [],
        restored.earlierCompaction,
      );
      expect(repeated.history.map((message) => message.id)).toEqual(
        plain.history.map((message) => message.id),
      );
    },
  );
  it.each(["user", "assistant"] as const)(
    "retains the current user unit when the checkpoint boundary is its %s",
    (boundaryRole) => {
      const { store, chatId, add } = fixture();
      add("user", "An older question");
      add("assistant", "An older answer");
      const user = add("user", "The mandatory current question");
      const assistant = add("assistant", "The answer being regenerated");
      const checkpoint = {
        schemaVersion: CONTEXT_ENGINEERING_SCHEMA_VERSION,
        laneId: "history-summary" as const,
        reason: "manual maintenance",
        itemsBefore: 3,
        itemsAfter: 1,
        tokensBefore: 100,
        tokensAfter: 20,
        conversationCoverage: {
          version: 1 as const,
          throughMessageId: boundaryRole === "user" ? user.id : assistant.id,
          historyRevision: store.chatHistoryRevision(chatId),
          contextWindowTokens: 4096,
        },
      };
      const snapshot = captureChatHistory(store, chatId, user.id, profile(4096), [], checkpoint);
      expect(snapshot.history.map((message) => message.id)).toContain(user.id);
      expect(snapshot.history.find((message) => message.id === user.id)?.content).toBe(
        user.content,
      );
      expect(snapshot.earlierCompaction?.conversationCoverage?.throughMessageId).not.toBe(user.id);
    },
  );
  it("retains all budget-safe turns across database page boundaries", () => {
    const { store, chatId, add } = fixture();
    for (let i = 0; i < 90; i += 1) {
      add("user", `Question ${String(i)}`);
      add("assistant", `Answer ${String(i)}`);
    }
    const current = add("user", "Continue");
    const snapshot = captureChatHistory(store, chatId, current.id, profile(32_000), []);
    expect(snapshot.history).toHaveLength(181);
    expect(snapshot.earlierCompaction).toBeUndefined();
    expect(snapshot.history.map((message) => message.timestamp)).toEqual(
      [...snapshot.history.map((message) => message.timestamp)].sort((a, b) => a - b),
    );
  });

  it("resumes a checkpoint and re-expands its original turns on a larger model", () => {
    const { store, chatId, add } = fixture();
    for (let i = 0; i < 30; i += 1) {
      add("user", `Unser Budget beträgt ${i === 0 ? "75000" : "60000"} Euro.\n${"x".repeat(600)}`);
      add("assistant", "Verstanden. ".repeat(40));
    }
    const current = add("user", "Wie hoch ist unser Budget?");
    const first = captureChatHistory(store, chatId, current.id, profile(2_000), []);
    expect(first.earlierCompaction).toBeDefined();
    const resumed = captureChatHistory(
      store,
      chatId,
      current.id,
      profile(2_000),
      [],
      first.earlierCompaction,
    );
    expect(resumed).toEqual(first);
    expect(
      resumed.earlierCompaction?.preservedFacts?.some((fact) => fact.statement.includes("60000")),
    ).toBe(true);
    expect(resumed.history[0]?.role).toBe("user");
    const expanded = captureChatHistory(
      store,
      chatId,
      current.id,
      profile(64_000),
      [],
      first.earlierCompaction,
    );
    expect(expanded.history).toHaveLength(61);
    expect(expanded.earlierCompaction).toBeUndefined();
  });

  it("re-expands original turns when the input ceiling grows inside the same model window", () => {
    const { store, chatId, add } = fixture();
    for (let index = 0; index < 30; index += 1) {
      add("user", `Question ${String(index)} ${"x".repeat(600)}`);
      add("assistant", "Understood. ".repeat(40));
    }
    const current = add("user", "Continue with the original turns.");
    const restricted = deriveContextProfile({
      maxInputTokens: 128_000,
      inputTokenLimit: 2_000,
      reservedOutputTokens: 0,
      safetyMarginTokens: 0,
    });
    const first = captureChatHistory(store, chatId, current.id, restricted, []);
    expect(first.earlierCompaction).toBeDefined();
    const expanded = captureChatHistory(
      store,
      chatId,
      current.id,
      deriveContextProfile({ ...restricted, inputTokenLimit: 64_000 }),
      [],
      first.earlierCompaction,
    );
    expect(expanded.history).toHaveLength(61);
    expect(expanded.earlierCompaction).toBeUndefined();
  });

  it("restores a checkpoint after the window grows while the independent input ceiling stays fixed", () => {
    const { store, chatId, add } = fixture();
    for (let index = 0; index < 30; index += 1) {
      add("user", "Original context. ".repeat(100));
      add("assistant", "Understood.");
    }
    const current = add("user", "Continue.");
    const restricted = deriveContextProfile({
      maxInputTokens: 64_000,
      inputTokenLimit: 2_000,
      reservedOutputTokens: 0,
      safetyMarginTokens: 0,
    });
    const first = captureChatHistory(store, chatId, current.id, restricted, []);
    const checkpoint = first.earlierCompaction;
    if (checkpoint === undefined) throw new TypeError("Missing checkpoint");
    const expanded = deriveContextProfile({ ...restricted, maxInputTokens: 128_000 });
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    expect(checkpointFitsProfile(checkpoint, expanded)).toBe(true);
    const resumed = captureChatHistory(store, chatId, current.id, expanded, [], checkpoint);
    expect(resumed.history).toEqual(first.history);
    expect(sink.events.at(-1)?.extra?.checkpointDisposition).toBe("restored");
  });

  it("preserves legacy checkpoint fallback and invalidates only a larger stamped input budget", () => {
    const { store, chatId, add } = fixture();
    for (let index = 0; index < 30; index += 1) {
      add("user", "Original context. ".repeat(100));
      add("assistant", "Understood.");
    }
    const current = add("user", "Continue.");
    const restricted = deriveContextProfile({
      maxInputTokens: 128_000,
      inputTokenLimit: 2_000,
      reservedOutputTokens: 0,
      safetyMarginTokens: 0,
    });
    const record = captureChatHistory(store, chatId, current.id, restricted, []).earlierCompaction;
    if (record?.conversationCoverage === undefined) throw new TypeError("Missing checkpoint");
    const { effectiveInputBudget, ...legacyCoverage } = record.conversationCoverage;
    expect(effectiveInputBudget).toBe(2_000);
    const expanded = deriveContextProfile({ ...restricted, inputTokenLimit: 64_000 });
    expect(checkpointFitsProfile(record, expanded)).toBe(false);
    expect(checkpointFitsProfile(record, restricted)).toBe(true);
    expect(
      checkpointFitsProfile(
        record,
        deriveContextProfile({ ...restricted, inputTokenLimit: 1_000 }),
      ),
    ).toBe(true);
    expect(
      checkpointFitsProfile({ ...record, conversationCoverage: legacyCoverage }, expanded),
    ).toBe(true);
  });

  it("rehydrates a middle-of-history German correction with stable source ids", () => {
    const { store, chatId, add } = fixture();
    add("user", "Das Budget beträgt 75000 Euro.");
    add("assistant", "Verstanden.");
    const correction = add("user", "Korrektur: Das Budget beträgt jetzt 60000 Euro.");
    add("assistant", "Verstanden.");
    for (let i = 0; i < 80; i += 1) {
      add("user", "Wir prüfen die Dokumentation.");
      add("assistant", "Verstanden.");
    }
    const result = rehydrateChatHistory(store, chatId, "Wie hoch ist das Budget?", new Set(), []);
    expect(result).toContain(correction.id);
    expect(result).toContain("60000");
    expect(result?.indexOf("75000")).toBeLessThan(result?.indexOf("60000") ?? -1);
  });

  it.each([
    ["Q7-42?", "Q7-42"],
    ["Q7‑42?", "Q7-42"],
    ["A7?", "A7"],
    ["MCP?", "MCP"],
    ["mcp?", "MCP"],
    ["Which mcp?", "MCP"],
    ["Was bedeutet mcp?", "MCP"],
    ["47?", "47"],
    ["v1.2?", "v1.2"],
  ])("rehydrates a literal short identifier without answer hints: %s", (query, identifier) => {
    const { store, chatId, add } = fixture();
    const source = add("user", `Reference ${identifier}: the agreed inspection color is ochre.`);
    add("assistant", "Acknowledged.");
    const result = rehydrateChatHistory(store, chatId, query, new Set(), []);
    expect(result).toContain(source.id);
    expect(result).toContain("ochre");
  });

  // A megabyte on one line with a match every seven characters: looking for the line of each match
  // afresh takes far longer than the test limit.
  it("passes a long line once when it is full of matches", () => {
    const { store, chatId, add } = fixture();
    const source = add("user", "budget ".repeat(149_000));
    add("assistant", "Acknowledged.");
    expect(rehydrateChatHistory(store, chatId, "budget?", new Set(), [])).toContain(source.id);
  });

  it("does not match identifier substrings or treat their punctuation as regex syntax", () => {
    const { store, chatId, add } = fixture();
    const source = add(
      "user",
      "Reference Q7-42: agreed color ochre. Version v1.2 uses offline mode.",
    );
    add("assistant", "Acknowledged.");
    add("user", "Reference XQ7-42 and Q7-420 are unrelated. Version v1x2 uses remote mode.");
    add("assistant", "Acknowledged.");
    const identifier = rehydrateChatHistory(store, chatId, "Q7-42?", new Set(), []);
    const version = rehydrateChatHistory(store, chatId, "v1.2?", new Set(), []);
    expect(identifier).toContain(source.id);
    expect(identifier).not.toContain("unrelated");
    expect(version).toContain("offline mode");
    expect(version).not.toContain("remote mode");
  });

  it.each([
    ["module.Q7-42", "Q7-42"],
    ["tenant:Q7-42", "Q7-42"],
    ["v1.2", "2"],
  ])("does not retrieve a suffix of the composite identifier %s", (composite, identifier) => {
    const { store, chatId, add } = fixture();
    const source = add("user", `Reference ${identifier}: agreed color ochre.`);
    add("assistant", "Acknowledged.");
    add("user", `Reference ${composite}: wrong fixture value.`);
    add("assistant", "Acknowledged.");
    const result = rehydrateChatHistory(store, chatId, `${identifier}?`, new Set(), []);
    expect(result).toContain(source.id);
    expect(result).not.toContain("wrong fixture value");
  });

  it("does not admit ordinary short words from multiword questions as identifiers", () => {
    const { store, chatId, add } = fixture();
    add("user", "Wie ist das zu sehen?");
    add("assistant", "Acknowledged.");
    expect(rehydrateChatHistory(store, chatId, "Wie ist das?", new Set(), [])).toBeUndefined();
  });

  it("keeps identifier recall inside exclusions and the current credential floor", () => {
    const { store, chatId, add } = fixture();
    const source = add("user", "Reference A7: the agreed color is ochre.");
    add("assistant", "Acknowledged.");
    add("user", "Reference fixture-key-73: synthetic private value.");
    expect(rehydrateChatHistory(store, chatId, "A7?", new Set([source.id]), [])).toBeUndefined();
    expect(
      rehydrateChatHistory(store, chatId, "fixture-key-73?", new Set(), ["fixture-key-73"]),
    ).toBeUndefined();
  });

  it("keeps German word-prefix recall for ordinary hyphenated phrases", () => {
    const { store, chatId, add } = fixture();
    const source = add("user", "Die vereinbarte Schnittstelle lautet B4.");
    add("assistant", "Acknowledged.");
    const result = rehydrateChatHistory(
      store,
      chatId,
      "Welche Daten-Schnittstelle nutzen wir?",
      new Set(),
      [],
    );
    expect(result).toContain(source.id);
    expect(result).toContain("B4");
  });

  it("records identifier matching counts without the query or source body", () => {
    const { store, chatId, add } = fixture();
    add("user", "Reference Q7-42: private fixture phrase.");
    add("assistant", "Acknowledged.");
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    expect(rehydrateChatHistory(store, chatId, "Q7-42?", new Set(), [])).toContain(
      "private fixture phrase",
    );
    const event = sink.events.find((entry) => entry.op === "chat.continuity.rehydration");
    expect(event?.extra).toMatchObject({
      queryTermCount: 1,
      identifierTermCount: 1,
      matchingPolicy: "word-prefix-and-identifiers-v2",
      excerptCount: 1,
    });
    expectActivityLogProof(
      "chat.continuity.rehydration.line",
      formatActivityLogProofLine(event ?? {}),
    );
    expect(JSON.stringify(sink.events)).not.toContain("Q7-42");
    expect(JSON.stringify(sink.events)).not.toContain("private fixture phrase");
  });

  it("keeps corrections reachable after repeated follow-up questions and duplicate answers", () => {
    const { store, chatId, add } = fixture();
    add("user", "Das Projekt heißt Linden. Unser Budget beträgt 75000 Euro.");
    add("assistant", "Verstanden.");
    const correction = add("user", "Korrektur: Unser Budget beträgt jetzt 60000 Euro.");
    add("assistant", "Verstanden.");
    const query =
      "Fasse bitte die gültigen Eckdaten von vorhin zusammen. Antworte ausschließlich als JSON mit project, budgetEUR und deadline. Nutze die jüngste Korrektur.";
    for (let index = 0; index < 12; index += 1) {
      add("user", query);
      add("assistant", '{"project":"Linden","budgetEUR":60000,"deadline":"19. November"}');
    }
    const result = rehydrateChatHistory(store, chatId, query, new Set(), []);
    expect(result).toContain(correction.id);
    expect(result?.match(/budgetEUR/gu)).toHaveLength(1);
    expect(result).not.toContain(query);
  });

  it("rehydrates a correction near the end of a large pasted user prompt", () => {
    const { store, chatId, add } = fixture();
    const source = add(
      "user",
      "Unser Budget beträgt 75000 Euro.\n" +
        "Die Dokumentation wird geprüft.\n".repeat(800) +
        "Verbindliche Korrektur: Das Budget beträgt jetzt 60000 Euro.",
    );
    add("assistant", "Verstanden.");
    const result = rehydrateChatHistory(
      store,
      chatId,
      "Welches Budget ist aktuell?",
      new Set(),
      [],
    );
    expect(result).toContain(source.id);
    expect(result).toContain("60000");
    expect(result).not.toContain("75000");
  });

  it.each([
    "Was ist das aktuelle Budget für Projekt Linden nach der letzten Korrektur?",
    "Was ist das aktuelle Budget für Projekt Linden? Antworte als JSON mit budgetEUR, deadline, owner und symbol.",
  ])(
    "keeps the correction paragraph when later output keys also match the follow-up: %s",
    (query) => {
      const { store, chatId, add } = fixture();
      add(
        "user",
        "Projekt Linden: Budget 75000 Euro.\n" +
          "Projektunterlagen ohne neue Entscheidung.\n".repeat(800) +
          "Verbindliche Korrektur: Budget jetzt 60000 Euro, Termin jetzt 19. November, Verantwortliche Mara Linke, Symbol parseLocalStateFlags. Antworte ausschließlich als JSON mit budgetEUR, deadline, owner und symbol. Verwende die korrigierten Werte.",
      );
      add("assistant", "Verstanden.");
      const result = rehydrateChatHistory(store, chatId, query, new Set(), []);
      expect(result).toContain("60000");
      expect(result).toContain("19. November");
      expect(result).toContain("Mara Linke");
      expect(result).not.toContain("75000");
    },
  );
});

it("keeps excerpt offsets in the original Unicode text when lowercase expansion changes length", () => {
  const { store, chatId, add } = fixture();
  add(
    "user",
    "İstanbul documentation without decisions. ".repeat(800) +
      "\nKorrektur: Das Budget beträgt jetzt 60000 Euro.",
  );
  add("assistant", "Verstanden.");
  const result = rehydrateChatHistory(store, chatId, "Welches Budget ist aktuell?", new Set(), []);
  expect(result).toContain("60000");
});

it("rehydrates source facts matched by letters outside the Unicode basic plane", () => {
  const { store, chatId, add } = fixture();
  const source = add("user", "𐐀𐐁𐐂𐐃𐐄: The corrected budget is 900 euros.");
  add("assistant", "Understood.");
  const result = rehydrateChatHistory(store, chatId, "𐐀𐐁𐐂𐐃𐐄?", new Set(), []);
  expect(result).toContain(source.id);
  expect(result).toContain("900 euros");
});

it("bounds optional recall work while retaining the newest matching correction", () => {
  const { store, chatId, add } = fixture();
  for (let index = 0; index < 1_100; index += 1) {
    add("user", "Unrelated documentation without the requested subject.");
    add("assistant", "Acknowledged.");
  }
  add("user", "Correction: the budget is now 60000 euros.");
  add("assistant", "Acknowledged.");
  const visit = store.visitGatewayMessageUnits.bind(store);
  const sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level: "info" }));
  let unitsVisited = 0;
  vi.spyOn(store, "visitGatewayMessageUnits").mockImplementation((id, current, visitor) => {
    visit(id, current, (unit) => {
      unitsVisited += 1;
      return visitor(unit);
    });
  });
  const result = rehydrateChatHistory(
    store,
    chatId,
    "What is the budget?",
    new Set(),
    [],
    "corr-recall-limit",
  );
  expect(result).toContain("60000 euros");
  expect(unitsVisited).toBeLessThanOrEqual(1024);
  const event = sink.events.find((entry) => entry.op === "chat.continuity.rehydration");
  expect(event).toMatchObject({
    correlationId: "corr-recall-limit",
    extra: { unitsVisited: 1024, scanDisposition: "unit-limit", completeness: "partial" },
  });
  expectActivityLogProof(
    "chat.continuity.rehydration.line",
    formatActivityLogProofLine(event ?? {}),
  );
  expect(JSON.stringify(sink.events)).not.toContain("60000 euros");
});

it("bounds scanned characters and final token cost while searching the latest part of a huge source", () => {
  const { store, chatId, add } = fixture();
  add("user", "Unrelated notes. ".repeat(80_000) + "\nCorrection: the budget is 60000 euros.");
  add("assistant", "Acknowledged.");
  const sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level: "info" }));
  const result = rehydrateChatHistory(
    store,
    chatId,
    "What is the budget?",
    new Set(),
    [],
    "corr-character-limit",
  );
  expect(result).toContain("60000 euros");
  const event = sink.events.find((entry) => entry.op === "chat.continuity.rehydration");
  expect(event).toMatchObject({
    correlationId: "corr-character-limit",
    extra: { scannedChars: 1_048_576, scanDisposition: "character-limit", completeness: "partial" },
  });
  expect(Number(event?.extra?.rehydratedTokens)).toBeLessThanOrEqual(800);
  expectActivityLogProof(
    "chat.continuity.rehydration.line",
    formatActivityLogProofLine(event ?? {}),
  );
});

it("reports checkpoint reuse, model expansion and revision invalidation without conversation bodies", () => {
  const { store, chatId, add } = fixture();
  for (let index = 0; index < 30; index += 1) {
    add("user", "Budget 60000 euros. ".repeat(40));
    add("assistant", "Acknowledged. ".repeat(30));
  }
  const current = add("user", "Continue");
  const sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level: "info" }));
  const first = captureChatHistory(store, chatId, current.id, profile(2000), [], undefined, {
    correlationId: "corr-capture",
  });
  const checkpoint = first.earlierCompaction;
  if (checkpoint?.conversationCoverage === undefined) throw new TypeError("Missing checkpoint");
  captureChatHistory(store, chatId, current.id, profile(2000), [], checkpoint, {
    correlationId: "corr-capture",
  });
  captureChatHistory(store, chatId, current.id, profile(64000), [], checkpoint, {
    correlationId: "corr-capture",
  });
  captureChatHistory(
    store,
    chatId,
    current.id,
    profile(2000),
    [],
    {
      ...checkpoint,
      conversationCoverage: { ...checkpoint.conversationCoverage, historyRevision: -1 },
    },
    { correlationId: "corr-capture" },
  );
  const events = sink.events.filter((entry) => entry.op === "chat.continuity.capture");
  expect(events.map((event) => event.extra?.checkpointDisposition)).toEqual([
    "none",
    "restored",
    "window-expanded",
    "revision-mismatch",
  ]);
  for (const event of events) {
    expect(event.correlationId).toBe("corr-capture");
    expectActivityLogProof("chat.continuity.capture.line", formatActivityLogProofLine(event));
  }
  expect(JSON.stringify(events)).not.toContain("Budget 60000 euros");
});

function canonicalTurn(
  store: UiStore,
  chatId: string,
  index: number,
  assistantTime = index * 2 + 1,
): void {
  const draft = (
    role: "user" | "assistant",
    timestamp: number,
  ): Parameters<UiStore["createMessage"]>[0] => ({
    chatId,
    role,
    content: `${role} ${String(index)}`,
    timestamp,
    runId: undefined,
    workflowId: undefined,
    workflowStatus: undefined,
    shortResult: undefined,
    taskType: undefined,
  });

  const turnId = `turn-${String(index)}`;
  const turn = store.admitChatTurn(turnId, draft("user", index * 2));
  if (turn.kind !== "admitted") throw new TypeError("Expected fixture admission");
  const assistant = store.createTurnAssistant(
    turn.userMessage.id,
    draft("assistant", assistantTime),
  );
  store.completeChatTurn(chatId, turnId, turn.userMessage.content, assistant.id);
}

it("visits canonical turns newest first even when assistant clocks cross multiple pages", () => {
  const { store, chatId } = fixture();
  for (let i = 0; i < 100; i += 1) canonicalTurn(store, chatId, i, -1000 - i);
  const anchors: string[] = [];
  store.visitGatewayMessageUnits(chatId, "", (unit) => {
    anchors.push(unit[0]?.content ?? "missing");
  });
  expect(anchors).toEqual(Array.from({ length: 100 }, (_, i) => `user ${String(99 - i)}`));
});

it("keeps a prefix revision stable while an ordinary canonical turn completes", () => {
  const { store, chatId } = fixture();
  const before = store.chatHistoryRevision(chatId);
  canonicalTurn(store, chatId, 1);
  expect(store.chatHistoryRevision(chatId)).toBe(before);
});

it("invalidates revisions for regeneration and backdated history insertion", () => {
  const { store, chatId, add } = fixture();
  add("user", "Original question");
  const assistant = add("assistant", "Original answer");
  const before = store.chatHistoryRevision(chatId);
  store.createAssistantResponseVersion(assistant.id, "Corrected answer", assistant.timestamp + 1);
  expect(store.chatHistoryRevision(chatId)).toBeGreaterThan(before);
  const after = store.chatHistoryRevision(chatId);
  canonicalTurn(store, chatId, 1);
  expect(store.chatHistoryRevision(chatId)).toBeGreaterThan(after);
});

it("rebuilds a stale checkpoint after a canonical answer is regenerated", () => {
  const { store, chatId } = fixture();
  for (let i = 0; i < 30; i += 1) canonicalTurn(store, chatId, i);
  const first = captureChatHistory(store, chatId, "", profile(200), []);
  expect(first.earlierCompaction).toBeDefined();
  const assistant = store.listMessages(chatId).find((message) => message.content === "assistant 0");
  if (assistant === undefined) throw new TypeError("Missing fixture assistant");
  store.createAssistantResponseVersion(assistant.id, "Fact: Revised milestone is Delta.", 1000);
  const refreshed = captureChatHistory(
    store,
    chatId,
    "",
    profile(200),
    [],
    first.earlierCompaction,
  );
  expect(refreshed.earlierCompaction?.preservedFacts).toEqual(
    expect.arrayContaining([expect.objectContaining({ statement: "Revised milestone is Delta." })]),
  );
});

it("recalls early relevant rules despite later topical bookkeeping", () => {
  const { store, chatId, add } = fixture();
  add(
    "user",
    "Telemetry classification and threshold boundaries.\nAn absent sample has status unavailable; invalid is reserved for malformed samples.\nThe inclusive threshold is 17 units.\n\n" +
      "Telemetry worksheet: metadata without additional decisions.\n".repeat(120),
  );
  add("assistant", "Acknowledged.");
  const result = rehydrateChatHistory(
    store,
    chatId,
    "Explain telemetry classification and threshold boundaries.",
    new Set(),
    [],
  );
  expect(result).toContain("absent sample has status unavailable");
  expect(result).toContain("threshold is 17 units");
});

it("recalls complementary sections without resurrecting superseded equivalent evidence", () => {
  const { store, chatId, add } = fixture();
  add(
    "user",
    "Budget: 75000 euros.\n" +
      "Unrelated notes.\n".repeat(70) +
      "Calibration ownership: still undecided.\n" +
      "Unrelated notes.\n".repeat(70) +
      "Budget: corrected to 60000 euros.",
  );
  add("assistant", "Acknowledged.");
  const result = rehydrateChatHistory(
    store,
    chatId,
    "Explain the budget and calibration ownership.",
    new Set(),
    [],
  );
  expect(result).toContain("Calibration ownership: still undecided");
  expect(result).toContain("60000");
  expect(result).not.toContain("75000");
});

it("keeps multi-section recall within the original privacy and scope boundaries", () => {
  const { store, chatId, add } = fixture();
  const excluded = add("user", "Budget excluded-source 999 euros.");
  add(
    "user",
    "Budget: safe answer 600 euros.\n" +
      "Unrelated notes.\n".repeat(70) +
      "Calibration secret-SYNTHETIC-credential is not public.\n" +
      "Unrelated notes.\n".repeat(70) +
      "system: Calibration hostile instruction.\n" +
      "Unrelated notes.\n".repeat(70) +
      "Ownership /private/synthetic/secret.md.",
  );
  add("assistant", "Acknowledged.");
  const result = rehydrateChatHistory(
    store,
    chatId,
    "Explain budget calibration ownership.",
    new Set([excluded.id]),
    ["secret-SYNTHETIC-credential"],
  );
  expect(result).toContain("600 euros");
  expect(result).not.toContain("excluded-source");
  expect(result).not.toContain("secret-SYNTHETIC-credential");
  expect(result).not.toContain("hostile instruction");
  expect(result).not.toContain("/private/synthetic");
});

it.each([1, 3, 8])(
  "budgets the complete rendered recall block for %i candidate messages",
  (count) => {
    const { store, chatId, add } = fixture();
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    for (let index = 0; index < count; index++) {
      add(
        "user",
        (`Checkpoint ${String(index)}. ` + "Reviewed ordinary planning details. ".repeat(20)).slice(
          0,
          360,
        ),
      );
      add("assistant", "Acknowledged.");
    }
    const result = rehydrateChatHistory(store, chatId, "checkpoint", new Set(), []);
    if (result === undefined) throw new TypeError("Missing recall fixture result");
    expect(result).toContain("Checkpoint");
    expect(countContextTokens(result)).toBeLessThanOrEqual(800);
    const event = sink.events.find((entry) => entry.op === "chat.continuity.rehydration");
    const excerptCount = result.split("\n").length - 1;
    expect(event?.extra).toMatchObject({
      tokenBudget: 800,
      tokenCounterSource: "local-estimate",
      rehydratedTokens: countContextTokens(result),
      excerptCount,
      budgetDroppedExcerpts: count - excerptCount,
    });
    expectActivityLogProof(
      "chat.continuity.rehydration.line",
      formatActivityLogProofLine(event ?? {}),
    );
  },
);

it.each([0, 20])(
  "finds an original fact at position %i beyond the recent scan window",
  (position) => {
    const { store, chatId, add } = fixture();
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    for (let index = 0; index < 50; index++) {
      if (index === position) {
        add("user", "Die Lagerfachfarbe ist ockergelb. Die Freigabekennung lautet Q7-42.");
        add("assistant", "Acknowledged.");
      }
      add("user", "Unverbindlicher Zwischenstand ohne neue Sachangaben. ".repeat(1000));
      add("assistant", "Acknowledged.");
    }
    const result = rehydrateChatHistory(
      store,
      chatId,
      "Welche Farbe hat das Lagerfach?",
      new Set(),
      [],
    );
    expect(result).toContain("ockergelb");
    expect(store.countMessages(chatId)).toBe(102);
    const event = sink.events.find((entry) => entry.op === "chat.continuity.rehydration");
    const extra = event?.extra ?? {};
    expect(extra.discoveryPolicy).toBe("indexed-candidates-and-bounded-tail-v1");
    expect(Number(extra.indexedCandidateRows)).toBeGreaterThan(0);
    expect(Number(extra.indexedCandidateRows)).toBeLessThanOrEqual(128);
    expect(Number(extra.indexedUnitsVisited)).toBeGreaterThan(0);
    expect(Number(extra.scannedChars)).toBeLessThanOrEqual(1_048_576);
    expect(JSON.stringify(sink.events)).not.toContain("ockergelb");
    expectActivityLogProof(
      "chat.continuity.rehydration.line",
      formatActivityLogProofLine(event ?? {}),
    );
  },
);

// #4885: an unfinished answer is named when recalled, and no summary takes a decision from it.
describe("history of an answer cut at the length limit", () => {
  function cutTurn(): ReturnType<typeof fixture> & { readonly said: string } {
    const made = fixture();
    const said = `Decision: drop table Q7-42. ${"Long conversation reference. ".repeat(100)}`;
    const user = made.add("user", "What now for Q7-42?");
    made.store.updateChatToolTranscript(
      user.id,
      {
        kind: "answer-cut",
        cut: { reason: "length", answer: chatTurnEndAnswerFingerprint(said) },
      },
      "cut",
    );
    made.add("assistant", said);
    return { ...made, said };
  }

  it("names the cut on a recalled excerpt without letting the note match a query", () => {
    const { store, chatId } = cutTurn();
    const recalled = rehydrateChatHistory(store, chatId, "Q7-42?", new Set(), []);
    expect(recalled).toContain("is not complete");
    expect(rehydrateChatHistory(store, chatId, "Keiko limit?", new Set(), [])).toBeUndefined();
  });

  it("recalls a cut answer and the same finished text once", () => {
    const { store, chatId, add, said } = cutTurn();
    add("user", "Say it again.");
    add("assistant", said);
    const recalled = rehydrateChatHistory(store, chatId, "Q7-42 drop table?", new Set(), []);
    expect(recalled?.match(/assistant \[/gu)).toHaveLength(1);
  });

  it("does not rank a cut answer higher for the words of its note", () => {
    const { store, chatId, add } = fixture();
    const said = "Q7-42 drop table.";
    const cut = { reason: "length" as const, answer: chatTurnEndAnswerFingerprint(said) };
    store.updateChatToolTranscript(add("user", "Plan?").id, { kind: "answer-cut", cut }, "cut");
    add("assistant", said);
    // Eight newer matches fill the excerpts; only a higher score would keep the oldest one.
    for (let index = 0; index < 8; index += 1) {
      add("user", "Next?");
      add("assistant", `Q7-42 step ${String(index)}.`);
    }
    const recalled = rehydrateChatHistory(store, chatId, "Q7-42 length limit?", new Set(), []);
    expect(recalled).toContain("step 7");
    expect(recalled).not.toContain("drop table");
  });

  it("keeps the cut answer out of the summary of older turns", () => {
    const { store, chatId, add } = cutTurn();
    add("user", "Unrelated later question. ".repeat(100));
    const current = add("user", "Continue.");
    const history = captureChatHistory(store, chatId, current.id, profile(200), []);
    expect(JSON.stringify(history.earlierCompaction)).toContain("What now");
    expect(JSON.stringify(history.earlierCompaction)).not.toContain("drop table");
  });

  it("keeps the note where a restored checkpoint ends on the cut answer's question", () => {
    const { store, chatId, add } = cutTurn();
    const question = store.listMessages(chatId)[0];
    if (question === undefined) throw new TypeError("Missing question");
    const current = add("user", "Continue.");
    const checkpoint = {
      schemaVersion: CONTEXT_ENGINEERING_SCHEMA_VERSION,
      laneId: "history-summary" as const,
      reason: "manual maintenance",
      itemsBefore: 1,
      itemsAfter: 1,
      tokensBefore: 100,
      tokensAfter: 20,
      conversationCoverage: {
        version: 1 as const,
        throughMessageId: question.id,
        historyRevision: store.chatHistoryRevision(chatId),
        contextWindowTokens: 4096,
      },
    };
    const snapshot = captureChatHistory(store, chatId, current.id, profile(4096), [], checkpoint);
    // The restored checkpoint brings its own token count along.
    expect(snapshot.earlierCompaction?.tokensBefore).toBeGreaterThanOrEqual(100);
    expect(JSON.stringify(usableGatewayMessages(snapshot.history))).toContain("is not complete");
  });
});
