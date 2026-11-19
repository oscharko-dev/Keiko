import { decodeStoredDocumentContext } from "./chatDocumentContext.js";
// ADR-0013 — chat_messages CRUD. shortResult is redacted+truncated to ≤200 chars BEFORE persist.

import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redact } from "@oscharko-dev/keiko-security";
import type {
  KnowledgePodRetrievalActivity,
  StoredPdfCitationPreviewCitation,
} from "@oscharko-dev/keiko-contracts";
import {
  createInMemoryUiStore,
  createNodeUiStore,
  UiStoreError,
  type ChatRole,
  type GroundedAnswer,
  type UiStore,
  type WorkflowStatus,
} from "./index.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { processServerLogSink } from "../process-log-sink.js";
import { purgeStoredGroundedMemory } from "./groundedMemoryPurge.js";
import { runMigrations } from "./schema.js";
import { rewindSchemaFixture } from "./legacySchemaTestFixture.js";
import { defaultServerDiagnosticSink, type ServerDiagnosticRecord } from "../diagnostics-log.js";

let tmp: string;
let proj: string;
let chatId: string;
let store: UiStore;

function makeRedactor(secret: string): (s: string) => string {
  return (s: string) => s.split(secret).join("[REDACTED]");
}

function groundedAnswer(overrides: Partial<GroundedAnswer> = {}): GroundedAnswer {
  const base: Extract<GroundedAnswer, { readonly groundingKind: "connected-context" }> = {
    groundingKind: "connected-context",
    userMessageId: "user-1",
    assistantMessageId: "assistant-1",
    evidenceRunId: "grounded-run-1",
    content: "Answer from package-lock.json.",
    citations: [
      {
        scopePath: "package-lock.json",
        lineRange: { startLine: 1, endLine: 48 },
        score: 0.91,
        stableId: "atom-package-lock",
      },
    ],
    uncertainty: [],
    omittedCount: 0,
    elapsedMs: 12,
    contextPack: {
      schemaVersion: "1",
      scopeId: "scope-1",
      scopeKind: "files",
      fileCount: 1,
      queryKind: "natural-language",
      usage: {
        searchCalls: 1,
        filesRead: 1,
        excerptBytes: 128,
        modelInputTokens: 64,
        modelOutputTokens: 12,
        elapsedMs: 12,
        rerankCalls: 0,
      },
      budget: {
        searchCallsMax: 16,
        filesReadMax: 32,
        excerptBytesMax: 131_072,
        modelInputTokensMax: 32_000,
        modelOutputTokensMax: 4_096,
        elapsedMsMax: 30_000,
        rerankCallsMax: 0,
      },
      citationCount: 1,
      omittedCount: 0,
      omittedCounts: {
        "outside-scope": 0,
        binary: 0,
        generated: 0,
        ignored: 0,
        "size-exceeded": 0,
        "near-duplicate": 0,
        "low-relevance": 0,
        "redacted-only": 0,
        "budget-exhausted": 0,
        "tool-unavailable": 0,
        "unsupported-format": 0,
        "no-text-layer": 0,
        "malformed-document": 0,
        "encrypted-document": 0,
      },
      uncertaintyCount: 0,
      elapsedMs: 12,
    },
  };
  return { ...base, ...overrides } as GroundedAnswer;
}

function retrievalActivity(): KnowledgePodRetrievalActivity {
  return {
    schemaVersion: "1",
    summary: {
      searchedCount: 1,
      skippedCount: 0,
      degradedCount: 0,
      deniedCount: 0,
      unavailableCount: 0,
      notSelectedCount: 0,
      denseCandidateCount: 2,
      lexicalCandidateCount: 1,
      fusedCandidateCount: 2,
      referenceCount: 1,
      citationCount: 0,
    },
    privacy: {
      localFirst: true,
      rawContentExposed: false,
      rawQueryExposed: false,
      privatePathsExposed: false,
      directVectorScoreComparison: false,
    },
    pods: [
      {
        podId: "cap-1" as KnowledgePodRetrievalActivity["pods"][number]["podId"],
        podKind: "pod",
        displayName: "Knowledge Pod",
        state: "searched",
        modes: ["local-only", "vector"],
        reasonCodes: ["searched"],
        sourceIds: ["src-1" as KnowledgePodRetrievalActivity["pods"][number]["sourceIds"][number]],
        counts: {
          sourceCount: 1,
          documentCount: 1,
          chunkCount: 2,
          vectorCount: 2,
          referenceCount: 1,
          citationCount: 0,
        },
      },
    ],
  };
}

function invalidRetrievalActivity(): KnowledgePodRetrievalActivity {
  return {
    ...retrievalActivity(),
    privacy: { ...retrievalActivity().privacy, rawQueryExposed: true },
  } as unknown as KnowledgePodRetrievalActivity;
}

function localKnowledgeAnswer(
  overrides: Partial<Extract<GroundedAnswer, { readonly groundingKind: "local-knowledge" }>> = {},
): GroundedAnswer {
  const base: Extract<GroundedAnswer, { readonly groundingKind: "local-knowledge" }> = {
    groundingKind: "local-knowledge",
    userMessageId: "user-1",
    assistantMessageId: "assistant-1",
    content: "Answer from a Knowledge Pod.",
    citations: [],
    uncertainty: [],
    omittedCount: 0,
    elapsedMs: 12,
    noEvidence: false,
    contextPack: {
      kind: "local-knowledge",
      scopeKind: "capsule",
      scopeId: "lk-1",
      scopeLabel: "Knowledge Pod",
      capsuleCount: 1,
      sourceCount: 1,
      citationCount: 0,
      referenceBudget: 16,
      referencesUsed: 1,
    },
    retrievalActivity: retrievalActivity(),
  };
  return { ...base, ...overrides };
}

function tamperGroundedAnswerJson(dbPath: string, messageId: string, raw: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("UPDATE chat_messages SET grounded_answer_json = ? WHERE id = ?").run(
      raw,
      messageId,
    );
  } finally {
    db.close();
  }
}

function tamperAssistantResponseVersionsJson(dbPath: string, messageId: string, raw: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("UPDATE chat_messages SET assistant_response_versions_json = ? WHERE id = ?").run(
      raw,
      messageId,
    );
  } finally {
    db.close();
  }
}

function tamperGroundedPreviewCitationsJson(dbPath: string, messageId: string, raw: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("UPDATE chat_messages SET grounded_preview_citations_json = ? WHERE id = ?").run(
      raw,
      messageId,
    );
  } finally {
    db.close();
  }
}

function createOnDiskStoreFixture(): {
  readonly dbPath: string;
  readonly chatId: string;
  readonly store: UiStore;
} {
  const dbPath = join(tmp, "keiko-ui.db");
  let now = 1;
  const nodeStore = createNodeUiStore(dbPath, {
    now: () => ++now,
    redactString: makeRedactor("SECRET-TOKEN"),
  });
  nodeStore.createProject(proj);
  const nodeChatId = nodeStore.createChat(proj, "node", "example-chat-model").id;
  return { dbPath, chatId: nodeChatId, store: nodeStore };
}

beforeEach(() => {
  tmp = mkdtempSync(join(realpathSync(tmpdir()), "keiko-messages-"));
  proj = join(tmp, "p");
  mkdirSync(proj);
  let t = 1;
  store = createInMemoryUiStore({ now: () => ++t, redactString: makeRedactor("SECRET-TOKEN") });
  store.createProject(proj);
  chatId = store.createChat(proj, "t", "example-chat-model").id;
});

afterEach(() => {
  store.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("durable user document context (#4157)", () => {
  it.each(["", "null", "42", "{}", "[null]", '[{"text":"private-corrupt-canary"}]'])(
    "refuses damaged stored document metadata without echoing its body (%s)",
    (raw) => {
      expect(() => decodeStoredDocumentContext(raw, "user")).toThrow(
        "Stored document context is invalid.",
      );
      expect(() => decodeStoredDocumentContext(raw, "user")).not.toThrow(/private-corrupt-canary/u);
    },
  );

  const document = {
    id: "doc-history",
    displayName: "sample.md",
    mimeType: "text/markdown",
    sizeBytes: 64,
    extractedBytes: 64,
    truncated: false,
    text: "Release fact cobalt-lantern. SECRET-TOKEN",
  };
  const draft = (): Parameters<UiStore["createMessage"]>[0] => ({
    chatId,
    role: "user" as const,
    content: "Read the attachment",
    timestamp: 10,
    runId: undefined,
    workflowId: undefined,
    workflowStatus: undefined,
    shortResult: undefined,
    taskType: undefined,
    documentContext: [document],
  });

  it("redacts before persistence and survives a real database reopen", () => {
    const fixture = createOnDiskStoreFixture();
    const message = fixture.store.createMessage({ ...draft(), chatId: fixture.chatId });
    expect(message.documentContext?.[0]?.text).toBe("Release fact cobalt-lantern. [REDACTED]");
    fixture.store.close();
    const reopened = createNodeUiStore(fixture.dbPath);
    try {
      expect(reopened.findMessageById(message.id)?.documentContext).toEqual(
        message.documentContext,
      );
      expect(reopened.findMessageById(message.id)?.content).toBe("Read the attachment");
      reopened.deleteChat(fixture.chatId);
      expect(reopened.findMessageById(message.id)).toBeUndefined();
    } finally {
      reopened.close();
    }
  });

  it("refuses non-user context and malformed or oversized attachment data", () => {
    expect(() => store.createMessage({ ...draft(), role: "assistant" })).toThrow(
      /user attachment/u,
    );
    for (const value of [
      null,
      [null],
      [{ ...document, text: "x".repeat(65537) }],
      Array(17).fill(document),
    ]) {
      expect(() =>
        store.createMessage({ ...draft(), documentContext: value } as unknown as Parameters<
          UiStore["createMessage"]
        >[0]),
      ).toThrow();
    }
    expect(store.listMessages(chatId)).toEqual([]);
  });
});

describe("discardLegacyTurnUserMessage", () => {
  function legacyUserMessage(
    content: string,
    timestamp: number,
  ): Parameters<UiStore["createMessage"]>[0] {
    return {
      chatId,
      role: "user",
      content,
      timestamp,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    };
  }

  function chatUpdatedAt(): number {
    const chat = store.listChats(proj).find((candidate) => candidate.id === chatId);
    if (chat === undefined) throw new Error("expected chat");
    return chat.updatedAt;
  }

  it("restores the pre-admission chat recency when the discarded row was the only activity", () => {
    const before = chatUpdatedAt();
    const admitted = store.createMessage(legacyUserMessage("rejected legacy turn", 500));
    // createMessage touches chats.updated_at — without the restore a REJECTED request still
    // promotes this chat in the recency-ordered history (the session-resume candidate).
    const touched = chatUpdatedAt();
    expect(touched).toBeGreaterThan(before);
    store.discardLegacyTurnUserMessage(chatId, admitted.id, before, touched);
    expect(store.listMessages(chatId)).toEqual([]);
    expect(chatUpdatedAt()).toBe(before);
  });

  it("keeps newer surviving message activity instead of rewinding past it", () => {
    const before = chatUpdatedAt();
    const admitted = store.createMessage(legacyUserMessage("rejected legacy turn", 500));
    const survivor = store.createMessage(legacyUserMessage("later surviving turn", 900));
    const touched = chatUpdatedAt();
    store.discardLegacyTurnUserMessage(chatId, admitted.id, before, touched);
    expect(store.listMessages(chatId)).toMatchObject([{ id: survivor.id }]);
    expect(chatUpdatedAt()).toBe(900);
  });

  it("leaves a concurrent accepted update's newer recency untouched", () => {
    const before = chatUpdatedAt();
    const admitted = store.createMessage(legacyUserMessage("rejected legacy turn", 500));
    const touched = chatUpdatedAt();
    // A rename lands while retrieval is in flight: updateChat advances updated_at past our
    // admission touch. The rollback owns only its own touch — the compare-and-set must miss
    // and the rename's newer recency must survive.
    store.updateChat(chatId, { title: "renamed while retrieval was in flight" });
    const renamed = chatUpdatedAt();
    expect(renamed).toBeGreaterThan(touched);
    store.discardLegacyTurnUserMessage(chatId, admitted.id, before, touched);
    expect(store.listMessages(chatId)).toEqual([]);
    expect(chatUpdatedAt()).toBe(renamed);
  });

  it("never deletes a ledger-owned or non-user row and leaves recency untouched", () => {
    const admission = store.admitChatTurn("turn-ledger-1", legacyUserMessage("ledger turn", 700));
    if (admission.kind !== "admitted") throw new Error("expected admitted ledger turn");
    const touched = chatUpdatedAt();
    store.discardLegacyTurnUserMessage(chatId, admission.userMessage.id, 1, touched);
    expect(store.listMessages(chatId)).toMatchObject([{ id: admission.userMessage.id }]);
    expect(chatUpdatedAt()).toBe(touched);
  });
});

describe("createMessage", () => {
  it("persists a minimal message with all optional fields undefined", () => {
    const m = store.createMessage({
      chatId,
      role: "user",
      content: "hello",
      timestamp: 100,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    expect(m.id).toBeTruthy();
    expect(m.chatId).toBe(chatId);
    expect(m.role).toBe("user");
    expect(m.content).toBe("hello");
    expect(m.timestamp).toBe(100);
    expect(m.runId).toBeUndefined();
    expect(m.shortResult).toBeUndefined();
  });

  it("bumps the parent chat updatedAt so recent chat ordering tracks message activity", () => {
    const before = store.listChats(proj).find((chat) => chat.id === chatId);
    store.createMessage({
      chatId,
      role: "user",
      content: "recent activity",
      timestamp: 101,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    const after = store.listChats(proj).find((chat) => chat.id === chatId);
    expect(after?.updatedAt).toBeGreaterThan(before?.updatedAt ?? 0);
  });

  it("persists optional workflow ref columns", () => {
    const m = store.createMessage({
      chatId,
      role: "system",
      content: "ok",
      timestamp: 200,
      runId: "run-1",
      workflowId: "unit-tests",
      workflowStatus: "completed",
      shortResult: "all good",
      taskType: undefined,
    });
    expect(m.runId).toBe("run-1");
    expect(m.workflowId).toBe("unit-tests");
    expect(m.workflowStatus).toBe("completed");
    expect(m.shortResult).toBe("all good");
  });

  it("attaches and reloads grounded answer metadata on assistant messages", () => {
    const assistant = store.createMessage({
      chatId,
      role: "assistant",
      content: "Answer from package-lock.json.",
      timestamp: 210,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    const answer = groundedAnswer({
      assistantMessageId: assistant.id,
      content: "Answer includes SECRET-TOKEN.",
    });

    const updated = store.attachGroundedAnswer(assistant.id, answer);
    const reloaded = store.listMessages(chatId).find((message) => message.id === assistant.id);

    expect(updated.groundedAnswer).toMatchObject({
      groundingKind: "connected-context",
      assistantMessageId: assistant.id,
      citations: [{ scopePath: "package-lock.json" }],
    });
    expect(reloaded?.groundedAnswer?.content).toBe("Answer includes [REDACTED].");
  });

  it("rejects invalid retrieval activity metadata before persistence", () => {
    const assistant = store.createMessage({
      chatId,
      role: "assistant",
      content: "Answer from a Knowledge Pod.",
      timestamp: 213,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });

    expect(() =>
      store.attachGroundedAnswer(
        assistant.id,
        localKnowledgeAnswer({
          assistantMessageId: assistant.id,
          retrievalActivity: invalidRetrievalActivity(),
        }),
      ),
    ).toThrow("Grounded answer retrieval activity is invalid.");
  });

  it.each([
    'String token = "fixture-value";\nString quoted = "\\\\";',
    'const password = "fixture-value";\r\nconst quoted = "\\\\";',
    'A quoted assignment: token="fixture-value" and a closing brace }.',
  ])("preserves grounded answer JSON around quoted assignments: %s", (content) => {
    const dbPath = join(tmp, "structured-answer.db");
    const subject = createNodeUiStore(dbPath, { redactString: redact });
    let persistedChatId: string;
    try {
      subject.createProject(proj);
      const chat = subject.createChat(proj, "Code redaction", "example-chat-model");
      persistedChatId = chat.id;
      const answer = groundedAnswer({ content });
      const assistant = subject.createMessage({
        chatId: chat.id,
        role: "assistant",
        content: redact(content),
        timestamp: 215,
        groundedAnswer: answer,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      });
      expect(assistant.groundedAnswer?.content).toBe(redact(content));
      expect(subject.listMessages(chat.id)[0]?.groundedAnswer?.content).toBe(redact(content));
      expect(answer.content).toBe(content);
      expect(assistant.groundedAnswer?.citations).toEqual(answer.citations);
      expect(assistant.groundedAnswer?.contextPack).toEqual(answer.contextPack);
      expect(subject.attachGroundedAnswer(assistant.id, answer).groundedAnswer?.content).toBe(
        redact(content),
      );
    } finally {
      subject.close();
    }
    const reopened = createNodeUiStore(dbPath, { redactString: redact });
    try {
      expect(reopened.listMessages(persistedChatId)[0]?.groundedAnswer?.content).toBe(
        redact(content),
      );
      expect(readFileSync(dbPath).includes(Buffer.from("fixture-value"))).toBe(false);
    } finally {
      reopened.close();
    }
  });

  it("refuses malformed stored grounded answer metadata on read", () => {
    const fixture = createOnDiskStoreFixture();
    const assistant = fixture.store.createMessage({
      chatId: fixture.chatId,
      role: "assistant",
      content: "Answer from a Knowledge Pod.",
      timestamp: 214,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    fixture.store.attachGroundedAnswer(
      assistant.id,
      localKnowledgeAnswer({ assistantMessageId: assistant.id }),
    );
    fixture.store.close();
    tamperGroundedAnswerJson(fixture.dbPath, assistant.id, "{");

    const reopened = createNodeUiStore(fixture.dbPath, { redactString: makeRedactor("SECRET") });
    try {
      expect(() => reopened.listMessages(fixture.chatId)).toThrow(
        "Stored grounded answer metadata is invalid.",
      );
    } finally {
      reopened.close();
    }
  });

  it("refuses invalid stored retrieval activity metadata on read", () => {
    const fixture = createOnDiskStoreFixture();
    const assistant = fixture.store.createMessage({
      chatId: fixture.chatId,
      role: "assistant",
      content: "Answer from a Knowledge Pod.",
      timestamp: 214,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    fixture.store.attachGroundedAnswer(
      assistant.id,
      localKnowledgeAnswer({ assistantMessageId: assistant.id }),
    );
    fixture.store.close();
    tamperGroundedAnswerJson(
      fixture.dbPath,
      assistant.id,
      JSON.stringify(
        localKnowledgeAnswer({
          assistantMessageId: assistant.id,
          retrievalActivity: invalidRetrievalActivity(),
        }),
      ),
    );

    const reopened = createNodeUiStore(fixture.dbPath, { redactString: makeRedactor("SECRET") });
    try {
      expect(() => reopened.listMessages(fixture.chatId)).toThrow(
        "Stored grounded answer retrieval activity is invalid.",
      );
    } finally {
      reopened.close();
    }
  });

  it("persists preview citations server-side without projecting them on chat messages", () => {
    const assistant = store.createMessage({
      chatId,
      role: "assistant",
      content: "Answer from package-lock.json.",
      timestamp: 215,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    const previewCitations: readonly StoredPdfCitationPreviewCitation[] = [
      {
        stableId: "preview-1",
        marker: "[1]",
        markerIndex: 1,
        documentLabel: "policy.pdf",
        sourceLabel: "Policy Capsule / Manual",
        lineage: {
          capsuleId: "cap-1" as never,
          sourceId: "src-1" as never,
          documentId: "doc-1" as never,
          chunkId: "chunk-1" as never,
        },
        documentMediaType: "application/pdf",
        documentContentHash: "hash-1",
        pageNumber: 7,
        pageLabel: "7",
        characterStart: 0,
        characterEnd: 32,
      },
    ];

    const updated = store.attachGroundedAnswer(
      assistant.id,
      groundedAnswer({ assistantMessageId: assistant.id }),
      previewCitations,
    );
    const reloaded = store.listMessages(chatId).find((message) => message.id === assistant.id);

    expect(updated.groundedAnswer?.assistantMessageId).toBe(assistant.id);
    expect(store.findGroundedPreviewCitations(assistant.id)).toEqual(previewCitations);
    expect(reloaded).not.toHaveProperty("groundedPreviewCitations");
  });

  it("logs a content-free diagnostic and drops a corrupted stored citation row (#2902 w4b)", () => {
    // FAILS BEFORE / PASSES AFTER: prior to this fix, a corrupted
    // grounded_preview_citations_json row was silently dropped — `records` below stayed empty.
    // The fix logs a structured, content-free diagnostic (error CLASS + a fixed reason label,
    // never the malformed row body) before returning `undefined`, exactly as before, to the caller.
    const fixture = createOnDiskStoreFixture();
    const assistant = fixture.store.createMessage({
      chatId: fixture.chatId,
      role: "assistant",
      content: "Answer from policy.pdf.",
      timestamp: 300,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    fixture.store.attachGroundedAnswer(
      assistant.id,
      groundedAnswer({ assistantMessageId: assistant.id }),
      [],
    );
    const corruptedRaw = '[{"stableId":"preview-1","marker":';
    tamperGroundedPreviewCitationsJson(fixture.dbPath, assistant.id, corruptedRaw);

    const records: ServerDiagnosticRecord[] = [];
    const spy = vi
      .spyOn(defaultServerDiagnosticSink, "record")
      .mockImplementation((record) => records.push(record));
    let result: unknown;
    try {
      result = fixture.store.findGroundedPreviewCitations(assistant.id);
    } finally {
      spy.mockRestore();
    }

    expect(result).toBeUndefined();
    expect(records).toHaveLength(1);
    const [record] = records;
    if (record === undefined) throw new Error("expected a diagnostic record");
    expect(record.source).toBe("store.messages.parse-grounded-preview-citations");
    expect(record.operation).toBe("store.messages.grounded-preview-citations.read");
    expect(record.message).toBe("grounded-preview-citations-row-dropped");
    expect(record.errorClass.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(record);
    expect(serialized).not.toContain(corruptedRaw);
    expect(serialized).not.toContain("preview-1");
  });

  it("rejects grounded answer metadata on non-assistant messages", () => {
    const user = store.createMessage({
      chatId,
      role: "user",
      content: "Which TypeScript version?",
      timestamp: 211,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });

    expect(() => store.attachGroundedAnswer(user.id, groundedAnswer())).toThrow(UiStoreError);
    expect(() =>
      store.createMessage({
        chatId,
        role: "user",
        content: "bad",
        timestamp: 212,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
        groundedAnswer: groundedAnswer(),
      }),
    ).toThrow(UiStoreError);
  });

  it("rejects run summary fields on non-system messages", () => {
    expect(() =>
      store.createMessage({
        chatId,
        role: "assistant",
        content: "ok",
        timestamp: 200,
        runId: "run-1",
        workflowId: "unit-tests",
        workflowStatus: "completed",
        shortResult: "all good",
        taskType: undefined,
      }),
    ).toThrow(UiStoreError);
  });

  it("rejects run summary fields without a runId", () => {
    expect(() =>
      store.createMessage({
        chatId,
        role: "system",
        content: "Verify started",
        timestamp: 200,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: "running",
        shortResult: undefined,
        taskType: "verify",
      }),
    ).toThrow(UiStoreError);
  });

  it("redacts shortResult before persist (no secret on disk)", () => {
    const m = store.createMessage({
      chatId,
      role: "system",
      content: "this content is NOT redacted",
      timestamp: 1,
      runId: "run-redacted",
      workflowId: undefined,
      workflowStatus: "running",
      shortResult: "leaked SECRET-TOKEN here",
      taskType: "verify",
    });
    expect(m.shortResult).toBe("leaked [REDACTED] here");
    // Reload from DB; redaction is at-rest.
    const reread = store.listMessages(chatId)[0];
    expect(reread?.shortResult).toBe("leaked [REDACTED] here");
  });

  it("truncates shortResult longer than 200 chars", () => {
    const huge = "x".repeat(500);
    const m = store.createMessage({
      chatId,
      role: "system",
      content: "c",
      timestamp: 1,
      runId: "run-truncated",
      workflowId: undefined,
      workflowStatus: "running",
      shortResult: huge,
      taskType: "verify",
    });
    expect(m.shortResult?.length).toBeLessThanOrEqual(200);
  });

  it("rejects an unknown role", () => {
    expect(() => {
      store.createMessage({
        chatId,
        role: "root" as unknown as ChatRole,
        content: "x",
        timestamp: 1,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      });
    }).toThrow(UiStoreError);
  });

  it("rejects an unknown workflowStatus value", () => {
    expect(() => {
      store.createMessage({
        chatId,
        role: "assistant",
        content: "x",
        timestamp: 1,
        runId: "r",
        workflowId: "w",
        workflowStatus: "banana" as unknown as WorkflowStatus,
        shortResult: undefined,
        taskType: undefined,
      });
    }).toThrow(UiStoreError);
  });

  it("rejects an empty content", () => {
    expect(() =>
      store.createMessage({
        chatId,
        role: "user",
        content: "",
        timestamp: 1,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      }),
    ).toThrow(UiStoreError);
  });

  it("rejects an empty runId when run summary fields are present", () => {
    expect(() =>
      store.createMessage({
        chatId,
        role: "system",
        content: "Verify started",
        timestamp: 1,
        runId: "",
        workflowId: undefined,
        workflowStatus: "running",
        shortResult: undefined,
        taskType: "verify",
      }),
    ).toThrow(UiStoreError);
  });

  it("rejects creation for an unknown chatId (FK violation)", () => {
    expect(() =>
      store.createMessage({
        chatId: "no-such-chat",
        role: "user",
        content: "x",
        timestamp: 1,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      }),
    ).toThrow(UiStoreError);
  });
});

describe("createMessage — cancelled + taskType (issue #66)", () => {
  it("accepts the cancelled workflow status", () => {
    const m = store.createMessage({
      chatId,
      role: "system",
      content: "x",
      timestamp: 1,
      runId: "r-1",
      workflowId: "unit-test-generation",
      workflowStatus: "cancelled",
      shortResult: undefined,
      taskType: undefined,
    });
    expect(m.workflowStatus).toBe("cancelled");
  });

  it("round-trips a taskType column", () => {
    const m = store.createMessage({
      chatId,
      role: "system",
      content: "x",
      timestamp: 1,
      runId: "r-2",
      workflowId: undefined,
      workflowStatus: "running",
      shortResult: undefined,
      taskType: "verify",
    });
    expect(m.taskType).toBe("verify");
    const list = store.listMessages(chatId);
    expect(list[0]?.taskType).toBe("verify");
  });

  it("rejects an invalid taskType pattern", () => {
    expect(() =>
      store.createMessage({
        chatId,
        role: "system",
        content: "x",
        timestamp: 1,
        runId: "r",
        workflowId: undefined,
        workflowStatus: "running",
        shortResult: undefined,
        taskType: "BAD TYPE",
      }),
    ).toThrow(UiStoreError);
  });
});

describe("createMessages (issue #66 atomic composer write)", () => {
  it("persists the user message and system run summary in one ordered batch", () => {
    const created = store.createMessages([
      {
        chatId,
        role: "user",
        content: "Verify requested.",
        timestamp: 10,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      },
      {
        chatId,
        role: "system",
        content: "Verify started",
        timestamp: 11,
        runId: "run-batch",
        workflowId: undefined,
        workflowStatus: "running",
        shortResult: undefined,
        taskType: "verify",
      },
    ]);
    expect(created).toHaveLength(2);
    expect(store.listMessages(chatId).map((m) => m.role)).toEqual(["user", "system"]);
  });

  it("rolls back the whole batch when the run summary row is invalid", () => {
    expect(() =>
      store.createMessages([
        {
          chatId,
          role: "user",
          content: "Verify requested.",
          timestamp: 10,
          runId: undefined,
          workflowId: undefined,
          workflowStatus: undefined,
          shortResult: undefined,
          taskType: undefined,
        },
        {
          chatId,
          role: "system",
          content: "Verify started",
          timestamp: 11,
          runId: undefined,
          workflowId: undefined,
          workflowStatus: "running",
          shortResult: undefined,
          taskType: "verify",
        },
      ]),
    ).toThrow(UiStoreError);
    expect(store.listMessages(chatId)).toHaveLength(0);
  });
});

describe("updateMessage (issue #66)", () => {
  it("patches workflowStatus + shortResult + taskType together", () => {
    const created = store.createMessage({
      chatId,
      role: "system",
      content: "Verify started",
      timestamp: 10,
      runId: "r-3",
      workflowId: undefined,
      workflowStatus: "running",
      shortResult: undefined,
      taskType: "verify",
    });
    const updated = store.updateMessage(created.id, {
      workflowStatus: "completed",
      shortResult: "Verification passed: 5 classifications.",
      taskType: "verify",
    });
    expect(updated.workflowStatus).toBe("completed");
    expect(updated.shortResult).toBe("Verification passed: 5 classifications.");
    expect(updated.taskType).toBe("verify");
    expect(updated.content).toBe("Verify started");
  });

  it("partial patch only updates the named fields", () => {
    const created = store.createMessage({
      chatId,
      role: "system",
      content: "Tests started",
      timestamp: 11,
      runId: "r-4",
      workflowId: "unit-test-generation",
      workflowStatus: "running",
      shortResult: "in flight",
      taskType: undefined,
    });
    const updated = store.updateMessage(created.id, { workflowStatus: "completed" });
    expect(updated.workflowStatus).toBe("completed");
    expect(updated.shortResult).toBe("in flight");
    expect(updated.workflowId).toBe("unit-test-generation");
  });

  it("throws on an unknown message id (404 shape)", () => {
    expect(() => store.updateMessage("no-such-id", { workflowStatus: "completed" })).toThrow(
      UiStoreError,
    );
  });

  it("rejects patching a non-run-summary message", () => {
    const created = store.createMessage({
      chatId,
      role: "user",
      content: "ordinary chat note",
      timestamp: 12,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    expect(() => store.updateMessage(created.id, { workflowStatus: "completed" })).toThrow(
      UiStoreError,
    );
  });

  it("rejects an invalid workflowStatus", () => {
    const created = store.createMessage({
      chatId,
      role: "system",
      content: "x",
      timestamp: 12,
      runId: "r-5",
      workflowId: undefined,
      workflowStatus: "running",
      shortResult: undefined,
      taskType: undefined,
    });
    expect(() =>
      store.updateMessage(created.id, {
        workflowStatus: "banana" as unknown as WorkflowStatus,
      }),
    ).toThrow(UiStoreError);
  });

  it("rejects an invalid taskType pattern on patch", () => {
    const created = store.createMessage({
      chatId,
      role: "system",
      content: "x",
      timestamp: 13,
      runId: "r-6",
      workflowId: undefined,
      workflowStatus: "running",
      shortResult: undefined,
      taskType: undefined,
    });
    expect(() => store.updateMessage(created.id, { taskType: "BAD" })).toThrow(UiStoreError);
  });

  it("truncates a shortResult longer than 200 chars", () => {
    const created = store.createMessage({
      chatId,
      role: "system",
      content: "x",
      timestamp: 14,
      runId: "r-7",
      workflowId: undefined,
      workflowStatus: "running",
      shortResult: undefined,
      taskType: undefined,
    });
    const huge = "x".repeat(500);
    const updated = store.updateMessage(created.id, { shortResult: huge });
    expect(updated.shortResult?.length).toBeLessThanOrEqual(200);
  });

  it("redacts a shortResult via the injected redactor", () => {
    const created = store.createMessage({
      chatId,
      role: "system",
      content: "x",
      timestamp: 15,
      runId: "r-8",
      workflowId: undefined,
      workflowStatus: "running",
      shortResult: undefined,
      taskType: undefined,
    });
    const updated = store.updateMessage(created.id, {
      shortResult: "carries SECRET-TOKEN forward",
    });
    expect(updated.shortResult).toBe("carries [REDACTED] forward");
  });

  it("rejects an empty patch with an invalid_request error", () => {
    const created = store.createMessage({
      chatId,
      role: "system",
      content: "x",
      timestamp: 16,
      runId: "r-9",
      workflowId: undefined,
      workflowStatus: "running",
      shortResult: undefined,
      taskType: undefined,
    });
    expect(() => store.updateMessage(created.id, {})).toThrow(UiStoreError);
  });
});

describe("createAssistantResponseVersion (issues #1405 and #2860)", () => {
  it("preserves prior assistant bodies as an explicit response-version chain", () => {
    const assistant = store.createMessage({
      chatId,
      role: "assistant",
      content: "stale answer",
      timestamp: 10,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });

    const updated = store.createAssistantResponseVersion(assistant.id, "replacement answer", 20);

    expect(updated).toMatchObject({
      id: assistant.id,
      chatId,
      role: "assistant",
      content: "replacement answer",
      timestamp: 20,
      responseVersion: 2,
      supersedesResponseVersion: 1,
      responseVersions: [
        { version: 1, content: "stale answer", timestamp: 10 },
        {
          version: 2,
          content: "replacement answer",
          timestamp: 20,
          supersedesVersion: 1,
        },
      ],
    });
    const third = store.createAssistantResponseVersion(assistant.id, "third answer", 30);
    expect(third.responseVersions).toMatchObject([
      { version: 1, content: "stale answer" },
      { version: 2, content: "replacement answer", supersedesVersion: 1 },
      { version: 3, content: "third answer", supersedesVersion: 2 },
    ]);
    expect(store.findMessageById(assistant.id)).toMatchObject({
      content: "third answer",
      responseVersion: 3,
      supersedesResponseVersion: 2,
    });
  });

  it("does not rewrite user turns through the regenerate update primitive", () => {
    const user = store.createMessage({
      chatId,
      role: "user",
      content: "original question",
      timestamp: 10,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });

    expect(() => store.createAssistantResponseVersion(user.id, "replacement", 20)).toThrow(
      UiStoreError,
    );
    expect(store.findMessageById(user.id)?.content).toBe("original question");
  });

  it("does not version grounded replies or detach their response-bound provenance", () => {
    const assistant = store.createMessage({
      chatId,
      role: "assistant",
      content: "grounded answer",
      timestamp: 10,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    const attached = store.attachGroundedAnswer(
      assistant.id,
      groundedAnswer({ assistantMessageId: assistant.id, content: assistant.content }),
    );

    expect(() => store.createAssistantResponseVersion(assistant.id, "replacement", 20)).toThrow(
      UiStoreError,
    );
    expect(store.findMessageById(assistant.id)).toEqual(attached);
    expect(store.findMessageById(assistant.id)?.responseVersions).toBeUndefined();
  });

  it("fails closed with a body-free error when stored version history is inconsistent", () => {
    const fixture = createOnDiskStoreFixture();
    const assistant = fixture.store.createMessage({
      chatId: fixture.chatId,
      role: "assistant",
      content: "original answer",
      timestamp: 10,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    fixture.store.createAssistantResponseVersion(assistant.id, "current answer", 20);
    fixture.store.close();
    tamperAssistantResponseVersionsJson(
      fixture.dbPath,
      assistant.id,
      JSON.stringify([
        { version: 1, content: "original answer", timestamp: 10 },
        { version: 2, content: "different body", timestamp: 20, supersedesVersion: 1 },
      ]),
    );

    const reopened = createNodeUiStore(fixture.dbPath, { redactString: makeRedactor("SECRET") });
    try {
      expect(() => reopened.findMessageById(assistant.id)).toThrow(
        "Stored assistant response versions are inconsistent.",
      );
    } finally {
      reopened.close();
    }
  });

  it("rejects empty replacement content", () => {
    const assistant = store.createMessage({
      chatId,
      role: "assistant",
      content: "answer",
      timestamp: 10,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });

    expect(() => store.createAssistantResponseVersion(assistant.id, "", 20)).toThrow(UiStoreError);
    expect(store.findMessageById(assistant.id)?.content).toBe("answer");
  });
});

describe("findMessageById", () => {
  it("returns the row when id matches", () => {
    const created = store.createMessage({
      chatId,
      role: "user",
      content: "lookup me",
      timestamp: 30,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    const found = store.findMessageById(created.id);
    expect(found).toBeDefined();
    expect(found?.id).toBe(created.id);
    expect(found?.content).toBe("lookup me");
  });

  it("returns undefined when id is absent", () => {
    expect(store.findMessageById("no-such-message")).toBeUndefined();
  });

  it("populates chatId on the returned row", () => {
    const created = store.createMessage({
      chatId,
      role: "assistant",
      content: "x",
      timestamp: 31,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    const found = store.findMessageById(created.id);
    expect(found?.chatId).toBe(chatId);
  });

  it("does not return a row from a different chat", () => {
    const otherChatId = store.createChat(proj, "other", "example-chat-model").id;
    const inOther = store.createMessage({
      chatId: otherChatId,
      role: "user",
      content: "in other chat",
      timestamp: 40,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    const inThis = store.createMessage({
      chatId,
      role: "user",
      content: "in this chat",
      timestamp: 41,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    const foundOther = store.findMessageById(inOther.id);
    expect(foundOther?.chatId).toBe(otherChatId);
    expect(foundOther?.content).toBe("in other chat");
    const foundThis = store.findMessageById(inThis.id);
    expect(foundThis?.chatId).toBe(chatId);
    expect(foundThis?.content).toBe("in this chat");
  });
});

describe("listMessages", () => {
  it("returns messages ordered by timestamp ASC", () => {
    store.createMessage({
      chatId,
      role: "user",
      content: "B",
      timestamp: 20,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    store.createMessage({
      chatId,
      role: "assistant",
      content: "A",
      timestamp: 10,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    const list = store.listMessages(chatId);
    expect(list.map((m) => m.content)).toEqual(["A", "B"]);
  });

  it("preserves insertion order when two messages share the same timestamp", () => {
    store.createMessages([
      {
        chatId,
        role: "user",
        content: "user first",
        timestamp: 50,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      },
      {
        chatId,
        role: "assistant",
        content: "assistant second",
        timestamp: 50,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      },
    ]);
    expect(store.listMessages(chatId).map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  it("returns the latest limited messages in chronological order", () => {
    for (let i = 0; i < 5; i += 1) {
      store.createMessage({
        chatId,
        role: i % 2 === 0 ? "user" : "assistant",
        content: `message ${String(i)}`,
        timestamp: i,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      });
    }

    expect(store.listMessages(chatId, 3).map((m) => m.content)).toEqual([
      "message 2",
      "message 3",
      "message 4",
    ]);
    expect(store.countMessages(chatId)).toBe(5);
  });

  it("returns an empty array for an unknown chatId (no throw)", () => {
    expect(store.listMessages("nope")).toEqual([]);
    expect(store.countMessages("nope")).toBe(0);
  });
});

describe("assistant memory context (#4215)", () => {
  const sent = { schemaVersion: 1, sentMemoryIds: ["mem-1", "mem-2"] } as const;
  const draft = (
    overrides: Partial<Parameters<UiStore["createMessage"]>[0]> = {},
  ): Parameters<UiStore["createMessage"]>[0] => ({
    chatId,
    role: "assistant" as const,
    content: "Answer.",
    timestamp: 400,
    runId: undefined,
    workflowId: undefined,
    workflowStatus: undefined,
    shortResult: undefined,
    taskType: undefined,
    ...overrides,
  });

  function tamperMemoryContextJson(dbPath: string, messageId: string, raw: string | null): void {
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare("UPDATE chat_messages SET memory_context_json = ? WHERE id = ?").run(
        raw,
        messageId,
      );
    } finally {
      db.close();
    }
  }

  it("stores ids with the assistant message and keeps them across a real database reopen", () => {
    const fixture = createOnDiskStoreFixture();
    const message = fixture.store.createMessage(
      draft({ chatId: fixture.chatId, memoryContext: sent }),
    );
    expect(message.memoryContext).toEqual(sent);
    fixture.store.close();
    const reopened = createNodeUiStore(fixture.dbPath);
    try {
      expect(reopened.findMessageById(message.id)?.memoryContext).toEqual(sent);
      expect(reopened.listMessages(fixture.chatId)[0]?.memoryContext).toEqual(sent);
    } finally {
      reopened.close();
    }
  });

  it("reads a message without the field as no information, not as no memory", () => {
    const message = store.createMessage(draft());
    expect(message.memoryContext).toBeUndefined();
    expect(store.findMessageById(message.id)?.memoryContext).toBeUndefined();
  });

  it("keeps an empty record distinct from an absent one", () => {
    const empty = { schemaVersion: 1, sentMemoryIds: [] } as const;
    const message = store.createMessage(draft({ memoryContext: empty }));
    expect(store.findMessageById(message.id)?.memoryContext).toEqual(empty);
  });

  it.each([
    ["a user message", { role: "user" as const }],
    ["a record with text", { memoryContext: { schemaVersion: 1, sentMemoryIds: [], text: "x" } }],
    ["duplicate ids", { memoryContext: { schemaVersion: 1, sentMemoryIds: ["a", "a"] } }],
    ["a wrong version", { memoryContext: { schemaVersion: 2, sentMemoryIds: [] } }],
  ])("refuses %s", (_label, override) => {
    expect(() =>
      store.createMessage(
        draft({ memoryContext: sent, ...override } as unknown as Parameters<
          UiStore["createMessage"]
        >[0]),
      ),
    ).toThrow(UiStoreError);
  });

  it("replaces the record with attachMessageMemoryContext and can clear it", () => {
    const message = store.createMessage(draft());
    expect(store.attachMessageMemoryContext(message.id, sent).memoryContext).toEqual(sent);
    expect(store.findMessageById(message.id)?.memoryContext).toEqual(sent);
    expect(store.attachMessageMemoryContext(message.id, undefined).memoryContext).toBeUndefined();
    expect(() => store.attachMessageMemoryContext("missing", sent)).toThrow(UiStoreError);
  });

  it("commits the record of a staged canonical assistant with its turn", () => {
    const admitted = store.admitChatTurn(
      "turn-4215",
      draft({ role: "user", content: "Question?", timestamp: 410, memoryContext: undefined }),
    );
    if (admitted.kind !== "admitted") throw new TypeError("expected admission");
    const staged = store.createTurnAssistant(
      admitted.userMessage.id,
      draft({ timestamp: 411, memoryContext: { schemaVersion: 1, sentMemoryIds: ["mem-1"] } }),
    );
    expect(staged.memoryContext?.sentMemoryIds).toEqual(["mem-1"]);
    expect(store.attachMessageMemoryContext(staged.id, sent).memoryContext).toEqual(sent);
    const completion = store.completeChatTurn(chatId, "turn-4215", "Question?", staged.id);
    expect(completion.kind).toBe("completed");
    expect(store.findMessageById(staged.id)?.memoryContext).toEqual(sent);
  });

  it("gives a regenerated version its own record and never carries the old one over", () => {
    const message = store.createMessage(draft({ memoryContext: sent }));
    const own = { schemaVersion: 1, sentMemoryIds: ["mem-3"] } as const;
    expect(
      store.createAssistantResponseVersion(message.id, "Second.", 401, own).memoryContext,
    ).toEqual(own);
    expect(
      store.createAssistantResponseVersion(message.id, "Third.", 402).memoryContext,
    ).toBeUndefined();
  });

  it("logs a content-free diagnostic and drops a corrupted stored record", () => {
    const fixture = createOnDiskStoreFixture();
    const message = fixture.store.createMessage(
      draft({ chatId: fixture.chatId, memoryContext: sent }),
    );
    tamperMemoryContextJson(
      fixture.dbPath,
      message.id,
      '{"schemaVersion":1,"sentMemoryIds":["canary',
    );
    const records: ServerDiagnosticRecord[] = [];
    const spy = vi
      .spyOn(defaultServerDiagnosticSink, "record")
      .mockImplementation((record) => records.push(record));
    try {
      expect(fixture.store.findMessageById(message.id)?.memoryContext).toBeUndefined();
      expect(fixture.store.findMessageById(message.id)?.content).toBe("Answer.");
    } finally {
      spy.mockRestore();
      fixture.store.close();
    }
    expect(records.length).toBeGreaterThan(0);
    expect(records[0]?.message).toBe("memory-context-row-dropped");
    expect(JSON.stringify(records)).not.toContain("canary");
  });
});

describe("stored grounded answers carry no memory text (#4215)", () => {
  const SECRET_TEXT = "PRIVATE-MEMORY-BODY-FINGERPRINT";
  const memoryResult = (): NonNullable<GroundedAnswer["memory"]> => ({
    context: {
      enabled: true,
      text: `# Relevant memories\n- ${SECRET_TEXT}`,
      memories: [
        {
          memoryId: "mem-1",
          bodyExcerpt: SECRET_TEXT,
          inclusionReason: "semantic",
          sourceKind: "explicit-user-instruction",
          sensitivity: "public",
          confidence: 1,
          status: "accepted",
          capturedAt: 1,
        },
      ],
      budget: { tokens: 10, used: 5 },
    },
    actions: [
      {
        kind: "candidate",
        proposalId: "p1",
        body: SECRET_TEXT,
        scopeLabel: "user",
        requiresApproval: false,
        status: "accepted",
      },
    ],
  });

  function rawGroundedJson(dbPath: string, messageId: string): string {
    const db = new DatabaseSync(dbPath);
    try {
      const row = db
        .prepare("SELECT grounded_answer_json AS raw FROM chat_messages WHERE id = ?")
        .get(messageId) as { raw: string };
      return row.raw;
    } finally {
      db.close();
    }
  }

  it("never stores the memory result of a new grounded answer, only ids on the message", () => {
    const fixture = createOnDiskStoreFixture();
    const assistant = fixture.store.createMessage({
      chatId: fixture.chatId,
      role: "assistant",
      content: "Answer.",
      timestamp: 500,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
      memoryContext: { schemaVersion: 1, sentMemoryIds: ["mem-1"] },
    });
    const attached = fixture.store.attachGroundedAnswer(
      assistant.id,
      groundedAnswer({ assistantMessageId: assistant.id, memory: memoryResult() }),
    );
    expect(attached.groundedAnswer).not.toHaveProperty("memory");
    expect(rawGroundedJson(fixture.dbPath, assistant.id)).not.toContain(SECRET_TEXT);
    expect(fixture.store.findMessageById(assistant.id)?.memoryContext?.sentMemoryIds).toEqual([
      "mem-1",
    ]);
    fixture.store.close();
  });

  it("cleans an old row that holds memory text, keeps it loadable, and is idempotent", () => {
    const fixture = createOnDiskStoreFixture();
    const assistant = fixture.store.createMessage({
      chatId: fixture.chatId,
      role: "assistant",
      content: "Answer.",
      timestamp: 501,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    fixture.store.attachGroundedAnswer(
      assistant.id,
      groundedAnswer({ assistantMessageId: assistant.id }),
    );
    fixture.store.close();
    const legacy = {
      ...groundedAnswer({ assistantMessageId: assistant.id }),
      memory: memoryResult(),
    };
    tamperGroundedAnswerJson(fixture.dbPath, assistant.id, JSON.stringify(legacy));
    expect(rawGroundedJson(fixture.dbPath, assistant.id)).toContain(SECRET_TEXT);

    const db = new DatabaseSync(fixture.dbPath);
    try {
      expect(purgeStoredGroundedMemory(db)).toBe(1);
      expect(purgeStoredGroundedMemory(db)).toBe(0);
    } finally {
      db.close();
    }
    expect(rawGroundedJson(fixture.dbPath, assistant.id)).not.toContain(SECRET_TEXT);
    const reopened = createNodeUiStore(fixture.dbPath);
    try {
      const loaded = reopened.findMessageById(assistant.id)?.groundedAnswer;
      expect(loaded?.content).toBe("Answer from package-lock.json.");
      expect(loaded).not.toHaveProperty("memory");
    } finally {
      reopened.close();
    }
  });

  it("runs the cleanup in the migration and reports a body-free count as a registered proof", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    rewindSchemaFixture(db, 80);
    db.exec(
      "INSERT INTO projects (path, name, favorite, created_at, last_opened_at) VALUES ('/p', 'p', 0, 1, 1)",
    );
    db.exec(
      "INSERT INTO chats (id, project_path, title, selected_model, created_at, updated_at) VALUES ('c1', '/p', 't', 'm', 1, 1)",
    );
    db.prepare(
      "INSERT INTO chat_messages (id, chat_id, role, content, timestamp, grounded_answer_json) VALUES ('a1', 'c1', 'assistant', 'x', 2, ?)",
    ).run(JSON.stringify({ groundingKind: "connected-context", memory: memoryResult() }));
    const write = vi.spyOn(processServerLogSink(), "write").mockImplementation(() => undefined);
    try {
      runMigrations(db, processServerLogSink());
      const event = write.mock.calls
        .map((call) => call[0])
        .find((candidate) => candidate.op === "store.grounded-memory.purged");
      if (event === undefined) throw new Error("expected a purge event");
      const line = formatActivityLogProofLine(event);
      expect(expectActivityLogProof("store.grounded-memory.purged.count", line)).toMatchObject({
        purgedCount: 1,
      });
      expect(line).not.toContain(SECRET_TEXT);
      const row = db.prepare("SELECT grounded_answer_json AS raw FROM chat_messages").get() as {
        raw: string;
      };
      expect(row.raw).not.toContain(SECRET_TEXT);
    } finally {
      write.mockRestore();
      db.close();
    }
  });
});
