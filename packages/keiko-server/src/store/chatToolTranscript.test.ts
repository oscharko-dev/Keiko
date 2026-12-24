import { CHAT_CUT_ANSWERS_MAX } from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  jiraOperationBindingForTool,
  jiraOperationForTool,
} from "../atlassian/jiraProviderComposition.js";
import { jiraChatWriteAction } from "../atlassian/jiraChatCatalogWrite.js";
import { jiraOperationActionDigest } from "@oscharko-dev/keiko-connectors/jira-provider";
import { mcpChatWriteAction } from "../mcp/mcpChatCatalogAdmission.js";
import {
  gitHubMutationApprovalDigest,
  gitHubReviewApprovalDigest,
} from "../github/reviewApprovalDigest.js";
import type { ChatToolExchange } from "@oscharko-dev/keiko-contracts/bff-wire";
import type { ChatToolMutationIntent } from "./chatToolMutationTypes.js";
import {
  validateToolResultEnvelope,
  type ToolResultValidationBinding,
} from "@oscharko-dev/keiko-tool-catalog";
import type { JiraChatToolWriteApprovalView as ChatToolWriteApprovalView } from "@oscharko-dev/keiko-contracts/runtime/chat-tool-authority";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { buildUiStoreOverDatabase, type UiStore } from "./index.js";
import {
  CHAT_TOOL_TRANSCRIPT_BASE_BYTES,
  CHAT_TOOL_TRANSCRIPT_MAX_BYTES,
  chatToolExchangeReservation,
  chatToolTranscriptAdmits,
  chatToolTranscriptOccupancy,
} from "./chatToolTranscript.js";
import { processServerLogSink } from "../process-log-sink.js";
import { jiraMutationDeclarations } from "@oscharko-dev/keiko-connectors/jira-provider";
import { CHAT_TOOL_TURN_BUDGET } from "../chat-tool-turn-budget.js";
import { runMigrations } from "./schema.js";
import { managedCatalogProjection } from "../tool-catalog/managedProviderCatalog.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import {
  formatActivityLogProofLine,
  expectActivityLogProof,
} from "../../../../tests/support/activity-log-proof.js";
import { analyzeLogText } from "@oscharko-dev/keiko-activity-log/reader";
import type {
  ToolDescriptor,
  ToolResultEnvelope,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";

const JIRA_MUTATION_DECLARATIONS = jiraMutationDeclarations();

const disposals: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose();
  vi.restoreAllMocks();
});
function fixture(
  redactString: (value: string) => string = (value) =>
    value.replaceAll("private-token", "[REDACTED]"),
): {
  store: UiStore;
  db: DatabaseSync;
  id: string;
  chatId: string;
  logs: ReturnType<typeof createBufferedServerLogSink>;
} {
  const db = new DatabaseSync(":memory:");
  runMigrations(db);
  const logs = createBufferedServerLogSink();
  const store = buildUiStoreOverDatabase(db, { redactString });
  disposals.push(() => {
    store.close();
  });
  const project = store.createProject(process.cwd());
  vi.spyOn(processServerLogSink(), "write").mockImplementation((event) => {
    logs.write(event);
  });
  const chat = store.createChat(project.path, "Synthetic", "synthetic");
  const message = store.createMessage({
    chatId: chat.id,
    role: "user",
    content: "Read Jira",
    timestamp: 1000,
    runId: undefined,
    workflowId: undefined,
    workflowStatus: undefined,
    shortResult: undefined,
    taskType: undefined,
  });
  return { store, db, id: message.id, chatId: chat.id, logs };
}
const call = { id: "tool-call-1", name: "jira_issue", arguments: { issueKey: "SYN-1" } };
function result(): ToolResultEnvelope {
  return {
    schemaVersion: 1,
    invocationId: "invocation-1",
    toolRef: null,
    projectionDigest: null,
    status: "denied",
    reason: "authority-invalid",
    page: null,
    data: null,
    effectStarted: false,
    metrics: { inputBytes: 0, outputBytes: 0, resultCount: 0, durationMs: 0 },
  };
}
function persistedCall(store: UiStore, id: string): ChatToolExchange["call"] | undefined {
  return store.findMessageById(id)?.toolTranscript?.exchanges[0]?.call;
}
describe("ordinary Chat structured tool transcript", () => {
  it.each([
    ["local", "mcp_local_files_read_ab12"],
    ["jira", "jira_issue"],
    ["read", "read_file"],
  ])("stores a call whose tool name contains the configured key %s", (key, name) => {
    const { store, id } = fixture((value) => value.replaceAll(key, "[REDACTED]"));
    store.updateChatToolTranscript(
      id,
      { kind: "started", call: { id: "call-1", name, arguments: { text: `a ${key} b` } } },
      "key-named-tool-proof",
    );
    expect(persistedCall(store, id)).toEqual({
      id: "call-1",
      name,
      arguments: { text: "a [REDACTED] b" },
    });
  });

  it("keeps runtime calls rollback-compatible and rejects unknown call origins", () => {
    const { store, db, id } = fixture();
    store.updateChatToolTranscript(
      id,
      { kind: "started", call: { ...call, origin: "runtime" } },
      "runtime-origin-proof",
    );
    expect(persistedCall(store, id)).toEqual(call);
    const row = db.prepare("SELECT tool_transcript_json FROM chat_messages WHERE id = ?").get(id);
    if (typeof row?.tool_transcript_json !== "string")
      throw new TypeError("Missing stored transcript");
    const stored = JSON.parse(row.tool_transcript_json) as {
      exchanges: { call: typeof call & { origin?: "runtime" } }[];
    };
    const storedCall = stored.exchanges[0]?.call;
    expect(Object.keys(storedCall ?? {}).sort()).toEqual(["arguments", "id", "name"]);
    if (storedCall === undefined) throw new TypeError("Missing stored call");
    storedCall.origin = "runtime";
    db.prepare("UPDATE chat_messages SET tool_transcript_json = ? WHERE id = ?").run(
      JSON.stringify(stored),
      id,
    );
    expect(persistedCall(store, id)).toEqual(call);
    const untouched = db
      .prepare("SELECT tool_transcript_json FROM chat_messages WHERE id = ?")
      .get(id);
    expect(untouched?.tool_transcript_json).toBe(JSON.stringify(stored));
    store.updateChatToolTranscript(id, { kind: "started", call }, "runtime-origin-proof");
    const rewritten = db
      .prepare("SELECT tool_transcript_json FROM chat_messages WHERE id = ?")
      .get(id);
    expect(rewritten?.tool_transcript_json).toBe(row.tool_transcript_json);
    expect(() => {
      store.updateChatToolTranscript(
        id,
        {
          kind: "started",
          call: { ...call, id: "invalid-origin", origin: "external" as "runtime" },
        },
        "runtime-origin-proof",
      );
    }).toThrow();
  });

  it("persists identity/result pairs, redacts bodies and never changes the user text", () => {
    const { store, id } = fixture();
    store.updateChatToolTranscript(
      id,
      { kind: "started", call: { ...call, arguments: { text: "private-token" } } },
      "transcript-proof",
    );
    store.updateChatToolTranscript(
      id,
      { kind: "settled", callId: call.id, result: result() },
      "transcript-proof",
    );
    const message = store.findMessageById(id);
    expect(message?.content).toBe("Read Jira");
    expect(message?.toolTranscript?.exchanges).toEqual([
      { call: { ...call, arguments: { text: "[REDACTED]" } }, result: result() },
    ]);
  });
  it("makes duplicate delivery idempotent and refuses changed calls or settlements", () => {
    const { store, id } = fixture();
    store.updateChatToolTranscript(id, { kind: "started", call }, "duplicate");
    store.updateChatToolTranscript(id, { kind: "started", call }, "duplicate");
    expect(store.findMessageById(id)?.toolTranscript?.exchanges).toHaveLength(1);
    expect(() => {
      store.updateChatToolTranscript(
        id,
        { kind: "started", call: { ...call, arguments: {} } },
        "duplicate",
      );
    }).toThrow();
    expect(() => {
      store.updateChatToolTranscript(
        id,
        { kind: "settled", callId: "unknown", result: result() },
        "duplicate",
      );
    }).toThrow();
    store.updateChatToolTranscript(
      id,
      { kind: "settled", callId: call.id, result: result() },
      "duplicate",
    );
    expect(() => {
      store.updateChatToolTranscript(
        id,
        { kind: "settled", callId: call.id, result: { ...result(), invocationId: "changed" } },
        "duplicate",
      );
    }).toThrow();
  });
  it("fails closed on corrupt stored transcripts and isolates legacy messages", () => {
    const { store, db, id } = fixture();
    expect(store.findMessageById(id)?.toolTranscript).toBeUndefined();
    db.prepare("UPDATE chat_messages SET tool_transcript_json = ? WHERE id = ?").run(
      '{"schemaVersion":2}',
      id,
    );
    expect(() => store.findMessageById(id)).toThrow("Stored Chat tool transcript is invalid");
  });
  it.each([
    '{"private-token":',
    JSON.stringify({
      schemaVersion: 1,
      exchanges: [{ call: { ...call, arguments: { text: "private-token" }, private: true } }],
    }),
    JSON.stringify({
      schemaVersion: 1,
      exchanges: [{ call: { ...call, arguments: { text: "private-token".repeat(262144) } } }],
    }),
  ])("normalizes corrupt private transcript input to one static failure %#", (json) => {
    const f = fixture();
    f.db.prepare("UPDATE chat_messages SET tool_transcript_json = ? WHERE id = ?").run(json, f.id);
    expect(() => f.store.findMessageById(f.id)).toThrow(
      new TypeError("Stored Chat tool transcript is invalid."),
    );
    expect(
      f.db.prepare("SELECT tool_transcript_json AS body FROM chat_messages WHERE id = ?").get(f.id)
        ?.body,
    ).toBe(json);
    expect(JSON.stringify(f.logs.events)).not.toContain("private-token");
  });
  it("bounds the transcript and refuses writes after canonical turn termination", () => {
    const { store, db, id } = fixture();
    // The bound is one exchange per tool call the largest turn envelope admits (#4175).
    const bound = CHAT_TOOL_TURN_BUDGET.maxToolCalls;
    // One real update, then the stored text is widened to the full bound: ten thousand rewrites
    // of a growing transcript would measure the test, not the bound.
    store.updateChatToolTranscript(
      id,
      { kind: "started", call: { ...call, id: "call-0" } },
      "bounded",
    );
    const seeded = db
      .prepare("SELECT tool_transcript_json AS body FROM chat_messages WHERE id = ?")
      .get(id)?.body;
    const stored = JSON.parse(typeof seeded === "string" ? seeded : "{}") as {
      exchanges: { call: { id: string } }[];
    };
    const first = stored.exchanges[0];
    if (first === undefined) throw new TypeError("Missing seeded exchange");
    stored.exchanges = Array.from({ length: bound }, (_, index) => ({
      ...first,
      call: { ...first.call, id: `call-${String(index)}` },
    }));
    db.prepare("UPDATE chat_messages SET tool_transcript_json = ? WHERE id = ?").run(
      JSON.stringify(stored),
      id,
    );
    expect(() => {
      store.updateChatToolTranscript(
        id,
        { kind: "started", call: { ...call, id: "overflow" } },
        "bounded",
      );
    }).toThrow();
    expect(store.findMessageById(id)?.toolTranscript?.exchanges).toHaveLength(bound);
    db.prepare("UPDATE chat_messages SET client_turn_state = 'failed' WHERE id = ?").run(id);
    expect(() => {
      store.updateChatToolTranscript(id, { kind: "started", call }, "terminated");
    }).toThrow("no longer pending");
  });

  it("reports the stored transcript bytes of a pending turn, and none before a first update", () => {
    const { store, db, id, chatId } = fixture();
    expect(store.chatToolTranscriptSize(id)).toEqual({ chatId, bytes: 0 });
    const wide = { ...call, arguments: { jql: "Prüfung äöü 測試" } };
    store.updateChatToolTranscript(id, { kind: "started", call: wide }, "bytes");
    const body = String(
      db.prepare("SELECT tool_transcript_json AS body FROM chat_messages WHERE id = ?").get(id)
        ?.body,
    );
    // Bytes, not characters: the bound is a byte bound.
    expect(Buffer.byteLength(body)).toBeGreaterThan(body.length);
    expect(store.chatToolTranscriptSize(id)).toEqual({ chatId, bytes: Buffer.byteLength(body) });
    expect(chatToolTranscriptOccupancy(db, id).bytes).toBe(Buffer.byteLength(body));
    expect(() => store.chatToolTranscriptSize("missing")).toThrow("Message");
    db.prepare("UPDATE chat_messages SET client_turn_state = 'failed' WHERE id = ?").run(id);
    expect(() => store.chatToolTranscriptSize(id)).toThrow("no longer pending");
  });

  it("admits an exchange only while the base share stays free beside the stored and held bytes", () => {
    const room = CHAT_TOOL_TRANSCRIPT_MAX_BYTES - CHAT_TOOL_TRANSCRIPT_BASE_BYTES;
    expect(chatToolTranscriptAdmits(0, 0, room)).toBe(true);
    expect(chatToolTranscriptAdmits(0, 0, room + 1)).toBe(false);
    expect(chatToolTranscriptAdmits(room - 10, 0, 10)).toBe(true);
    expect(chatToolTranscriptAdmits(room - 10, 0, 11)).toBe(false);
    expect(chatToolTranscriptAdmits(room - 10, 5, 5)).toBe(true);
    expect(chatToolTranscriptAdmits(room - 10, 6, 5)).toBe(false);
  });

  it("stores a public consent view only for its owning Chat", () => {
    const { store, id, chatId } = fixture();
    const grant = {
      kind: "jira-chat-read",
      grantId: "grant-1",
      chatId,
      podId: "pod-1",
      bindingGeneration: 1,
      authenticationGeneration: 1,
      state: "pending",
      disclosureVersion: "jira-chat-read-v1",
      requestedAt: 1000,
      expiresAt: 2000,
    } as const;
    expect(() => {
      store.updateChatToolTranscript(
        id,
        { kind: "read-consent", grant: { ...grant, chatId: "other-chat" } },
        "consent",
      );
    }).toThrow("mismatch");
    store.updateChatToolTranscript(id, { kind: "read-consent", grant }, "consent");
    expect(store.findMessageById(id)?.toolTranscript?.readGrant).toEqual(grant);
    expect(() => {
      store.updateChatToolTranscript(
        id,
        { kind: "read-consent", grant: { ...grant, authRef: "private-reference" } as typeof grant },
        "consent",
      );
    }).toThrow("Invalid tool consent");
  });

  it("stores the closed claim marker once, reads it back and refuses anything else (#4355)", () => {
    const { store, id, logs } = fixture();
    expect(store.findMessageById(id)?.toolTranscript?.claimNotice).toBeUndefined();
    store.updateChatToolTranscript(
      id,
      { kind: "claim-notice", notice: "no-jira-create" },
      "notice",
    );
    store.updateChatToolTranscript(
      id,
      { kind: "claim-notice", notice: "no-jira-create" },
      "notice",
    );
    expect(store.findMessageById(id)?.toolTranscript?.claimNotice).toBe("no-jira-create");
    expect(() => {
      store.updateChatToolTranscript(
        id,
        { kind: "claim-notice", notice: "Note from Keiko" as "no-jira-create" },
        "notice",
      );
    }).toThrow("Invalid claim notice");
    // The closed value, and nothing else, reaches the registered line.
    const event = logs.events.filter((entry) => entry.op === "chat.tool-transcript.updated").at(-1);
    const line = formatActivityLogProofLine(event ?? {});
    expectActivityLogProof("chat.tool-transcript.updated.line", line);
    expect(line).toContain("no-jira-create");
    expect(line).toContain("claim-notice");
  });

  it.each(["no-jira-approval", "jira-report-not-generated"] as const)(
    "persists the closed %s notice independently of the answer body",
    (notice) => {
      const { store, id, logs } = fixture();
      store.updateChatToolTranscript(id, { kind: "claim-notice", notice }, "jira-download");
      expect(store.findMessageById(id)?.toolTranscript?.claimNotice).toBe(notice);
      const event = logs.events
        .filter((entry) => entry.op === "chat.tool-transcript.updated")
        .at(-1);
      const line = formatActivityLogProofLine(event ?? {});
      expectActivityLogProof("chat.tool-transcript.updated.line", line);
      expect(line).toContain(notice);
      store.updateChatToolTranscript(
        id,
        { kind: "claim-notice", notice: undefined },
        "jira-download",
      );
      expect(store.findMessageById(id)?.toolTranscript?.claimNotice).toBeUndefined();
    },
  );

  it("clears the marker when the final answer no longer claims, and never hands it to another message (#4355)", () => {
    const { store, id, chatId, logs } = fixture();
    store.updateChatToolTranscript(id, { kind: "claim-notice", notice: "no-jira-create" }, "n");
    store.updateChatToolTranscript(id, { kind: "claim-notice", notice: undefined }, "n");
    expect(store.findMessageById(id)?.toolTranscript?.claimNotice).toBeUndefined();
    // The cleared state is a line without the closed value: absent means cleared.
    const cleared = logs.events
      .filter((entry) => entry.op === "chat.tool-transcript.updated")
      .at(-1);
    expect(formatActivityLogProofLine(cleared ?? {})).not.toContain("no-jira-create");
    store.updateChatToolTranscript(
      id,
      { kind: "claim-notice", notice: "tool-call-not-executed" },
      "n",
    );
    const other = store.createMessage({
      chatId,
      role: "user",
      content: "Another turn",
      timestamp: 2000,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    expect(store.findMessageById(other.id)?.toolTranscript?.claimNotice).toBeUndefined();
    expect(store.findMessageById(id)?.toolTranscript?.claimNotice).toBe("tool-call-not-executed");
  });

  const END = {
    reason: "deadline",
    answer: "64:0123abcd",
    completed: [{ tool: "jira_create", key: "REQ-1" }],
    unconfirmed: [{ tool: "jira_draft", item: 2, state: "uncertain" }],
    unsettled: [],
    notDone: [],
    moreCount: 0,
    readCount: 3,
    refusedCount: 1,
  } as const;

  it("stores the turn ending as closed facts, reads it back and refuses anything else (#4355)", () => {
    const { store, id, logs } = fixture();
    expect(store.findMessageById(id)?.toolTranscript?.turnEnd).toBeUndefined();
    store.updateChatToolTranscript(id, { kind: "turn-end", end: END }, "ending");
    expect(store.findMessageById(id)?.toolTranscript?.turnEnd).toEqual(END);
    for (const bad of [
      { ...END, reason: "Jira is down" },
      { ...END, extra: 1 },
      { ...END, completed: [{ tool: "jira_create", body: "text" }] },
      { ...END, unconfirmed: [{ tool: "jira_draft", state: "Created" }] },
      { ...END, readCount: -1 },
      { ...END, moreCount: 1.5 },
    ]) {
      expect(() => {
        store.updateChatToolTranscript(
          id,
          { kind: "turn-end", end: bad as unknown as typeof END },
          "ending",
        );
      }).toThrow("Invalid turn ending");
    }
    expect(store.findMessageById(id)?.toolTranscript?.turnEnd).toEqual(END);
    // Only the closed reason reaches the registered line, never a tool name or a key.
    const event = logs.events.filter((entry) => entry.op === "chat.tool-transcript.updated").at(-1);
    const line = formatActivityLogProofLine(event ?? {});
    expectActivityLogProof("chat.tool-transcript.updated.line", line);
    expect(line).toContain("turn-end");
    expect(line).toContain("deadline");
    expect(line).not.toContain("REQ-1");
    expect(line).not.toContain("jira_create");
  });

  it("keeps one record per cut answer, also after the turn completed, and logs the reason only", () => {
    const { store, db, id, logs } = fixture();
    db.prepare("UPDATE chat_messages SET client_turn_state = 'completed' WHERE id = ?").run(id);
    const first = { reason: "length", answer: "3:0000000a" } as const;
    const second = { reason: "length", answer: "4:0000000b" } as const;
    for (const cut of [first, first, second])
      store.updateChatToolTranscript(id, { kind: "answer-cut", cut }, "cut");
    expect(store.findMessageById(id)?.toolTranscript?.cutAnswers).toEqual([first, second]);
    expect(() => {
      store.updateChatToolTranscript(
        id,
        { kind: "answer-cut", cut: { reason: "length", answer: "the answer text" } },
        "cut",
      );
    }).toThrow("Invalid cut answer record");
    const event = logs.events.filter((entry) => entry.op === "chat.tool-transcript.updated").at(-1);
    const line = formatActivityLogProofLine(event ?? {});
    expectActivityLogProof("chat.tool-transcript.updated.line", line);
    expect(line).toContain("answer-cut");
    expect(line).toContain("length");
    expect(line).not.toContain("0000000b");
  });

  // 1.9.0 refuses a transcript with a key it does not know, which would cost the whole chat after a
  // downgrade. A table it does not read costs nothing.
  it("keeps cut records out of the stored transcript and removes them with their message", () => {
    const { store, db, id } = fixture();
    const column = (): unknown =>
      db.prepare("SELECT tool_transcript_json AS json FROM chat_messages WHERE id = ?").get(id)
        ?.json;
    const cut = { reason: "length", answer: "3:0000000a" } as const;
    store.updateChatToolTranscript(id, { kind: "answer-cut", cut }, "cut");
    expect(column()).toBeNull();
    store.updateChatToolTranscript(id, { kind: "started", call }, "keep");
    expect(column()).not.toContain("cutAnswers");
    expect(store.findMessageById(id)?.toolTranscript?.cutAnswers).toEqual([cut]);
    db.prepare("DELETE FROM chat_messages WHERE id = ?").run(id);
    expect(db.prepare("SELECT COUNT(*) AS n FROM chat_answer_cuts").get()?.n).toBe(0);
  });

  it("skips a cut row it cannot read and says so once", () => {
    const { store, db, id, logs } = fixture();
    const cut = { reason: "length", answer: "3:0000000a" } as const;
    store.updateChatToolTranscript(id, { kind: "answer-cut", cut }, "cut");
    db.prepare("INSERT INTO chat_answer_cuts (message_id, answer, reason) VALUES (?, ?, ?)").run(
      id,
      "4:0000000b",
      "a-newer-reason",
    );
    expect(store.findMessageById(id)?.toolTranscript?.cutAnswers).toEqual([cut]);
    expect(store.findMessageById(id)?.toolTranscript?.cutAnswers).toEqual([cut]);
    const warned = logs.events.filter(
      (entry) => entry.op === "chat.tool-transcript.marker-omitted",
    );
    expect(warned).toHaveLength(1);
    // Another unreadable row is another finding.
    db.prepare("INSERT INTO chat_answer_cuts (message_id, answer, reason) VALUES (?, ?, ?)").run(
      id,
      "5:0000000c",
      "another-reason",
    );
    store.findMessageById(id);
    expect(
      logs.events.filter((entry) => entry.op === "chat.tool-transcript.marker-omitted"),
    ).toHaveLength(2);
  });

  // The reading of a page asks only for the records, and must not lose an unreadable one unseen.
  it("says once that it skipped a cut row when it reads a question for a page", () => {
    const { store, db, id, chatId, logs } = fixture();
    db.prepare("INSERT INTO chat_answer_cuts (message_id, answer, reason) VALUES (?, ?, ?)").run(
      id,
      "6:0000000d",
      "a-newer-reason",
    );
    const later = store.createMessage({
      chatId,
      role: "assistant",
      content: "Later",
      timestamp: 2000,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    expect(store.listCutQuestions(chatId, later.id)).toEqual([{ id, cutAnswers: [] }]);
    const other = store.createChat(process.cwd(), "Other", "synthetic");
    const elsewhere = store.createMessage({
      chatId: other.id,
      role: "assistant",
      content: "Elsewhere",
      timestamp: 3000,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    expect(store.listCutQuestions(other.id, elsewhere.id)).toEqual([]);
    // A row of another chat is no anchor either.
    expect(store.listCutQuestions(chatId, elsewhere.id)).toEqual([]);
    expect(
      logs.events.filter((entry) => entry.op === "chat.tool-transcript.marker-omitted"),
    ).toHaveLength(1);
  });

  it("leaves the Chat's history revision alone, which the answer itself moves", () => {
    const { store, db, id } = fixture();
    const revision = (): unknown => db.prepare("SELECT history_revision AS n FROM chats").get()?.n;
    const before = revision();
    store.updateChatToolTranscript(
      id,
      { kind: "answer-cut", cut: { reason: "length", answer: "3:0000000a" } },
      "cut",
    );
    expect(revision()).toBe(before);
  });

  it("creates the cut table in a store that is already on the current version", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    db.exec("DROP TABLE chat_answer_cuts");
    runMigrations(db);
    expect(db.prepare("SELECT COUNT(*) AS n FROM chat_answer_cuts").get()?.n).toBe(0);
    db.close();
  });

  it("never evicts a cut record and withdraws one only for its own text", () => {
    const { store, db, id } = fixture();
    const cuts = Array.from({ length: CHAT_CUT_ANSWERS_MAX }, (_, index) => ({
      reason: "length" as const,
      answer: `1:${index.toString(16).padStart(8, "0")}`,
    }));
    for (const cut of cuts) store.updateChatToolTranscript(id, { kind: "answer-cut", cut }, "cut");
    expect(() => {
      store.updateChatToolTranscript(
        id,
        { kind: "answer-cut", cut: { reason: "length", answer: "2:000000ff" } },
        "cut",
      );
    }).toThrow("Too many cut answers");
    db.prepare("UPDATE chat_messages SET client_turn_state = 'completed' WHERE id = ?").run(id);
    const [first, ...others] = cuts;
    store.updateChatToolTranscript(
      id,
      { kind: "answer-whole", answer: first?.answer ?? "" },
      "whole",
    );
    expect(store.findMessageById(id)?.toolTranscript?.cutAnswers).toEqual(others);
    expect(() => {
      store.updateChatToolTranscript(id, { kind: "answer-whole", answer: "some text" }, "whole");
    }).toThrow("Invalid cut answer record");
  });

  // Owner decision 2026-11-24: trimming the conversation to the model's window is shown, never
  // silent. Only the count is stored and logged.
  function storedElision(store: UiStore, id: string): unknown {
    return store.findMessageById(id)?.toolTranscript?.contextElision;
  }
  function storeElision(store: UiStore, id: string, elision: unknown): void {
    store.updateChatToolTranscript(
      id,
      {
        kind: "context-elision",
        elision: elision as { readonly elidedResultCount: number } | undefined,
      },
      "fitted",
    );
  }

  it("stores how many tool results reached the model only as a summary and refuses anything else", () => {
    const { store, id } = fixture();
    expect(storedElision(store, id)).toBeUndefined();
    storeElision(store, id, { elidedResultCount: 7 });
    expect(storedElision(store, id)).toEqual({ elidedResultCount: 7 });
    for (const bad of [
      { elidedResultCount: 0 },
      { elidedResultCount: 1.5 },
      { elidedResultCount: "7" },
      { elidedResultCount: 7, tool: "jira_create" },
    ]) {
      expect(() => {
        storeElision(store, id, bad);
      }).toThrow("Invalid context elision");
    }
    expect(storedElision(store, id)).toEqual({ elidedResultCount: 7 });
    storeElision(store, id, undefined);
    expect(storedElision(store, id)).toBeUndefined();
  });

  it("logs only the count of summarised tool results", () => {
    const { store, id, logs } = fixture();
    storeElision(store, id, { elidedResultCount: 7 });
    const event = logs.events.filter((entry) => entry.op === "chat.tool-transcript.updated").at(-1);
    const line = formatActivityLogProofLine(event ?? {});
    expectActivityLogProof("chat.tool-transcript.updated.line", line);
    expect(line).toContain("context-elision");
    expect(event?.extra).toMatchObject({ phase: "context-elision", elidedResultCount: 7 });
  });

  // An invalid optional marker must never cost the conversation its tool history: it is dropped on
  // read (the stored English answer is what the Chat shows) and recorded once, body-free.
  it.each([
    ["turnEnd", { reason: "Jira is down" }, "turn-end"],
    ["turnEnd", "not an object", "turn-end"],
    ["claimNotice", "Note from Keiko", "claim-notice"],
    ["contextElision", { elidedResultCount: -1 }, "context-elision"],
  ] as const)("drops an invalid %s on read and keeps the exchanges (#4355)", (key, bad, name) => {
    const { store, db, id, logs } = fixture();
    store.updateChatToolTranscript(id, { kind: "started", call }, "keep");
    const row = db.prepare("SELECT tool_transcript_json FROM chat_messages WHERE id = ?").get(id);
    const stored = JSON.parse(String(row?.tool_transcript_json)) as Record<string, unknown>;
    stored[key] = bad;
    db.prepare("UPDATE chat_messages SET tool_transcript_json = ? WHERE id = ?").run(
      JSON.stringify(stored),
      id,
    );
    const read = store.findMessageById(id)?.toolTranscript;
    expect(read?.exchanges.map((exchange) => exchange.call.id)).toEqual([call.id]);
    expect(read?.[key]).toBeUndefined();
    // Every read drops it afresh, and the evidence line is written once per stored text.
    expect(store.findMessageById(id)?.toolTranscript?.[key]).toBeUndefined();
    const dropped = logs.events.filter(
      (entry) => entry.op === "chat.tool-transcript.marker-omitted",
    );
    expect(dropped).toHaveLength(1);
    const line = formatActivityLogProofLine(dropped[0] ?? {});
    expectActivityLogProof("chat.tool-transcript.marker-omitted.line", line);
    expect(line).toContain(name);
    expect(line).not.toContain("Jira is down");
    // The conversation goes on: a valid ending can be stored over the dropped one.
    store.updateChatToolTranscript(id, { kind: "turn-end", end: END }, "again");
    expect(store.findMessageById(id)?.toolTranscript?.turnEnd).toEqual(END);
  });

  it("clears the ending when a later final answer is not one, and never hands it to another message (#4355)", () => {
    const { store, id, chatId } = fixture();
    store.updateChatToolTranscript(id, { kind: "turn-end", end: END }, "n");
    store.updateChatToolTranscript(id, { kind: "turn-end", end: undefined }, "n");
    expect(store.findMessageById(id)?.toolTranscript?.turnEnd).toBeUndefined();
    store.updateChatToolTranscript(id, { kind: "turn-end", end: END }, "n");
    const other = store.createMessage({
      chatId,
      role: "user",
      content: "Another turn",
      timestamp: 2000,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    expect(store.findMessageById(other.id)?.toolTranscript?.turnEnd).toBeUndefined();
    expect(store.findMessageById(id)?.toolTranscript?.turnEnd).toEqual(END);
  });

  it("records only identity digests and counts through the registered activity projection", () => {
    const { store, id, logs } = fixture();
    store.updateChatToolTranscript(id, { kind: "started", call }, "transcript-proof");
    const event = logs.events.find((entry) => entry.op === "chat.tool-transcript.updated");
    const line = formatActivityLogProofLine(event ?? {});
    expectActivityLogProof("chat.tool-transcript.updated.line", line);
    expect(line).not.toContain("SYN-1");
    expect(line).not.toContain(id);
    expect(analyzeLogText(line).timelines).toMatchObject([
      { correlationId: "transcript-proof", lines: [{ op: "chat.tool-transcript.updated" }] },
    ]);
  });
});

const mutationCall = {
  id: "mutation-call",
  name: "jira_comment",
  arguments: { issueKey: "SYN-1", body: "comment" },
};
function approval(f: ReturnType<typeof fixture>): ChatToolWriteApprovalView {
  return {
    kind: "jira-chat-write",
    approvalId: "approval-1",
    chatId: f.chatId,
    podId: "d5f5681e-ce98-4c3c-b27e-51d707c9d018",
    bindingGeneration: 1,
    authenticationGeneration: 1,
    invocationId: sha256Hex(canonicalise({ messageId: f.id, callId: mutationCall.id })),
    operation: "jira.comment",
    actionDigest: sha256Hex(
      canonicalise({
        operation: "jira.comment",
        argumentsDigest: sha256Hex(canonicalise(mutationCall.arguments)),
      }),
    ),
    state: "pending",
    requestedAt: 1000,
    expiresAt: 2000,
  };
}
function mutationResult(): ToolResultEnvelope {
  return validateToolResultEnvelope({
    ...result(),
    invocationId: "catalog-invocation-1",
    toolRef: { canonicalId: "keiko.jira.comment", contractVersion: 1 },
    projectionDigest: "c".repeat(64),
  });
}
function startWrite(f: ReturnType<typeof fixture>): ChatToolWriteApprovalView {
  const view = approval(f);
  f.store.updateChatToolTranscript(
    f.id,
    { kind: "started", call: mutationCall },
    "write-transcript",
  );
  f.store.updateChatToolTranscript(
    f.id,
    { kind: "write-approval", callId: mutationCall.id, approval: view },
    "write-transcript",
  );
  return view;
}
function saveApproval(f: ReturnType<typeof fixture>, view: ChatToolWriteApprovalView): void {
  f.store.updateChatToolTranscript(
    f.id,
    { kind: "write-approval", callId: mutationCall.id, approval: view },
    "write-transcript",
  );
}

// A verdict is kept per message: the same approval text under another message is a new question.
describe("an approval checked once is not trusted under another message", () => {
  function secondMessage(f: ReturnType<typeof fixture>): string {
    return f.store.createMessage({
      chatId: f.chatId,
      role: "user",
      content: "Read Jira",
      timestamp: 1001,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    }).id;
  }

  it("refuses a whole stored transcript copied onto another message", () => {
    const f = fixture();
    startWrite(f);
    expect(persistedCall(f.store, f.id)).toBeDefined();
    const other = secondMessage(f);
    f.db
      .prepare(
        `UPDATE chat_messages SET tool_transcript_json =
           (SELECT tool_transcript_json FROM chat_messages WHERE id = ?) WHERE id = ?`,
      )
      .run(f.id, other);
    expect(() => f.store.findMessageById(other)).toThrow();
  });

  it("refuses an exchange copied into another message's transcript", () => {
    const f = fixture();
    startWrite(f);
    expect(persistedCall(f.store, f.id)).toBeDefined();
    const other = secondMessage(f);
    f.store.updateChatToolTranscript(other, { kind: "started", call }, "write-transcript");
    // Appended beside another call, so the whole stored text is one that was never checked.
    f.db
      .prepare(
        `UPDATE chat_messages SET tool_transcript_json = json_insert(tool_transcript_json,
           '$.exchanges[#]', json((SELECT json_extract(tool_transcript_json, '$.exchanges[0]')
             FROM chat_messages WHERE id = ?))) WHERE id = ?`,
      )
      .run(f.id, other);
    expect(() => f.store.findMessageById(other)).toThrow();
  });
});

type GitHubApprovalView = Extract<
  NonNullable<ChatToolExchange["approval"]>,
  { kind: "mcp-chat-write" }
>;

function gitHubApprovalFixture(): {
  readonly proof: GitHubApprovalView & {
    readonly githubReview: NonNullable<GitHubApprovalView["githubReview"]>;
  };
  readonly save: (view: GitHubApprovalView) => void;
  readonly observed: () => ChatToolExchange["approval"];
} {
  const f = fixture();
  const operation = "github.submit-review";
  const call = {
    id: "github-review-call",
    name: "github_submit_review",
    arguments: { draftId: "staged-review", digest: "b".repeat(64), event: "COMMENT" },
  };
  const githubReview = {
    repository: "synthetic/sample",
    repositoryId: 7,
    number: 12,
    head: "c".repeat(40),
    event: "COMMENT" as const,
    body: "Synthetic staged review",
    comments: [],
    digest: call.arguments.digest,
  };
  const proof = {
    kind: "mcp-chat-write" as const,
    approvalId: "github-approval",
    chatId: f.chatId,
    configurationDigest: "a".repeat(64),
    invocationId: sha256Hex(canonicalise({ messageId: f.id, callId: call.id })),
    operation,
    actionDigest: gitHubReviewApprovalDigest(
      operation,
      sha256Hex(canonicalise(call.arguments)),
      githubReview,
    ),
    state: "pending" as const,
    requestedAt: 1000,
    expiresAt: 2000,
    githubReview,
  };
  f.store.updateChatToolTranscript(f.id, { kind: "started", call }, "github-proof");
  return {
    proof,
    save: (view): void => {
      f.store.updateChatToolTranscript(
        f.id,
        { kind: "write-approval", callId: call.id, approval: view },
        "github-proof",
      );
    },
    observed: (): ChatToolExchange["approval"] =>
      f.store.findMessageById(f.id)?.toolTranscript?.exchanges[0]?.approval,
  };
}

describe("durable Chat mutation projections", () => {
  it("pins a settlement's independent mutation outcome across duplicate delivery", () => {
    const f = fixture();
    startWrite(f);
    const settled = {
      kind: "settled",
      callId: mutationCall.id,
      result: mutationResult(),
      mutationOutcome: "unknown",
    } as const;
    f.store.updateChatToolTranscript(f.id, settled, "mutation-outcome");
    f.store.updateChatToolTranscript(f.id, settled, "mutation-outcome");
    expect(() => {
      f.store.updateChatToolTranscript(
        f.id,
        { ...settled, mutationOutcome: "succeeded" },
        "mutation-outcome",
      );
    }).toThrow("identity conflict");
    expect(() => {
      f.store.updateChatToolTranscript(
        f.id,
        { kind: "settled", callId: mutationCall.id, result: mutationResult() },
        "mutation-outcome",
      );
    }).toThrow("identity conflict");
    expect(f.store.findMessageById(f.id)?.toolTranscript?.exchanges[0]?.mutationOutcome).toBe(
      "unknown",
    );
  });

  it.each(["approved", "claimed", "rejected", "expired", "revoked"] as const)(
    "refuses a late pending update after %s",
    (state) => {
      const f = fixture();
      const view = startWrite(f);
      saveApproval(f, { ...view, state });
      expect(() => {
        saveApproval(f, view);
      }).toThrow("identity conflict");
      expect(f.store.findMessageById(f.id)?.toolTranscript?.exchanges[0]?.approval?.state).toBe(
        state,
      );
    },
  );

  it("allows observed forward states but never resurrects a terminal decision", () => {
    const f = fixture();
    const view = startWrite(f);
    for (const state of ["approved", "claimed", "revoked"] as const)
      saveApproval(f, { ...view, state });
    saveApproval(f, { ...view, state: "revoked" });
    expect(() => {
      saveApproval(f, { ...view, state: "approved" });
    }).toThrow();
    expect(() => {
      saveApproval(f, { ...view, state: "claimed" });
    }).toThrow();
  });

  it.each([
    "chatId",
    "invocationId",
    "actionDigest",
    "operation",
    "approvalId",
    "bindingGeneration",
  ] as const)("rejects changed %s in a retained approval", (key) => {
    const f = fixture();
    const view = startWrite(f);
    const changes = {
      chatId: "other-chat",
      invocationId: "other-turn",
      actionDigest: "f".repeat(64),
      operation: "jira.edit",
      approvalId: "other-approval",
      bindingGeneration: 2,
    };
    expect(() => {
      saveApproval(f, { ...view, [key]: changes[key] });
    }).toThrow();
  });

  it.each([
    "chat",
    "turn",
    "arguments",
    "operation",
    "unknown-outcome",
    "unsettled-outcome",
    "read-outcome",
    "result-tool",
  ] as const)("fails closed when durable %s linkage is corrupt", (kind) => {
    const f = fixture();
    const view = startWrite(f);
    const row: Record<string, unknown> = { call: mutationCall, approval: view };
    if (kind === "chat") row.approval = { ...view, chatId: "another-chat" };
    if (kind === "turn") row.approval = { ...view, invocationId: "another-turn" };
    if (kind === "arguments") row.call = { ...mutationCall, arguments: { body: "another effect" } };
    if (kind === "operation") row.call = { ...mutationCall, name: "jira_edit" };
    if (kind === "unknown-outcome")
      Object.assign(row, { result: mutationResult(), mutationOutcome: "pending" });
    if (kind === "unsettled-outcome") row.mutationOutcome = "unknown";
    if (kind === "result-tool")
      Object.assign(row, {
        result: {
          ...mutationResult(),
          toolRef: { canonicalId: "keiko.jira.edit", contractVersion: 1 },
        },
        mutationOutcome: "unknown",
      });
    if (kind === "read-outcome")
      Object.assign(row, {
        call,
        approval: undefined,
        result: mutationResult(),
        mutationOutcome: "unknown",
      });
    f.db
      .prepare("UPDATE chat_messages SET tool_transcript_json = ? WHERE id = ?")
      .run(JSON.stringify({ schemaVersion: 1, exchanges: [row] }), f.id);
    expect(() => f.store.findMessageById(f.id)).toThrow("Stored Chat tool transcript is invalid");
  });
  it("fails closed on a tampered row after the same message was read and verified", () => {
    const f = fixture();
    const view = startWrite(f);
    const valid = f.db
      .prepare("SELECT tool_transcript_json AS json FROM chat_messages WHERE id = ?")
      .get(f.id) as { json: string };
    expect(f.store.findMessageById(f.id)?.toolTranscript).toBeDefined();
    expect(f.store.findMessageById(f.id)?.toolTranscript).toBeDefined();
    const row = { call: mutationCall, approval: { ...view, chatId: "another-chat" } };
    f.db
      .prepare("UPDATE chat_messages SET tool_transcript_json = ? WHERE id = ?")
      .run(JSON.stringify({ schemaVersion: 1, exchanges: [row] }), f.id);
    expect(() => f.store.findMessageById(f.id)).toThrow("Stored Chat tool transcript is invalid");
    f.db
      .prepare("UPDATE chat_messages SET tool_transcript_json = ? WHERE id = ?")
      .run(valid.json, f.id);
    expect(f.store.findMessageById(f.id)?.toolTranscript).toBeDefined();
  });

  it("keeps a cancelled envelope and observed mutation outcome independently readable", () => {
    const f = fixture();
    startWrite(f);
    const cancelled = validateToolResultEnvelope({
      ...mutationResult(),
      status: "cancelled",
      reason: "explicit-cancellation",
      effectStarted: true,
      toolRef: { canonicalId: "keiko.jira.comment", contractVersion: 1 },
      projectionDigest: "c".repeat(64),
    });
    f.store.updateChatToolTranscript(
      f.id,
      {
        kind: "settled",
        callId: mutationCall.id,
        result: cancelled,
        mutationOutcome: "succeeded-unconfirmed",
      },
      "cancelled-mutation",
    );
    expect(f.store.findMessageById(f.id)?.toolTranscript?.exchanges[0]).toMatchObject({
      result: { status: "cancelled", data: null },
      mutationOutcome: "succeeded-unconfirmed",
    });
  });
});

const draftCall = {
  id: "draft-call",
  name: "jira_draft",
  arguments: {
    items: [
      { ref: "epic", projectId: "10000", issueTypeId: "10001", fields: { summary: "Epic" } },
      {
        ref: "task",
        projectId: "10000",
        issueTypeId: "10002",
        fields: { summary: "Task" },
        parent: { fieldId: "parent", ref: "epic" },
      },
    ],
  },
};
function draftApproval(f: ReturnType<typeof fixture>): ChatToolWriteApprovalView {
  return {
    ...approval(f),
    invocationId: sha256Hex(canonicalise({ messageId: f.id, callId: draftCall.id })),
    operation: "jira.draft",
    actionDigest: sha256Hex(
      canonicalise({
        operation: "jira.draft",
        argumentsDigest: sha256Hex(canonicalise(draftCall.arguments)),
      }),
    ),
  };
}
function saveDraftApproval(f: ReturnType<typeof fixture>, view: ChatToolWriteApprovalView): void {
  f.store.updateChatToolTranscript(
    f.id,
    { kind: "write-approval", callId: draftCall.id, approval: view },
    "draft-transcript",
  );
}
function startDraft(f: ReturnType<typeof fixture>): ChatToolWriteApprovalView {
  const view = draftApproval(f);
  f.store.updateChatToolTranscript(f.id, { kind: "started", call: draftCall }, "draft-transcript");
  saveDraftApproval(f, view);
  return view;
}
function storedDraftApproval(f: ReturnType<typeof fixture>): unknown {
  return f.store.findMessageById(f.id)?.toolTranscript?.exchanges[0]?.approval;
}

describe("a backlog draft's deselection is part of the one approval (#4178)", () => {
  it("admits the approving transition's deselection and pins it through every later state", () => {
    const f = fixture();
    const view = startDraft(f);
    const approved = { ...view, state: "approved", excludedItemRefs: ["task"] } as const;
    saveDraftApproval(f, approved);
    saveDraftApproval(f, approved);
    saveDraftApproval(f, { ...approved, state: "claimed" });
    expect(storedDraftApproval(f)).toMatchObject({ state: "claimed", excludedItemRefs: ["task"] });
    saveDraftApproval(f, { ...approved, state: "revoked" });
    expect(storedDraftApproval(f)).toMatchObject({ state: "revoked", excludedItemRefs: ["task"] });
  });

  it.each([
    ["dropped when claimed", "claimed", undefined],
    ["changed when claimed", "claimed", ["epic"]],
    ["extended when claimed", "claimed", ["task", "epic"]],
    ["dropped when expired", "expired", undefined],
  ] as const)("refuses an approved deselection %s", (_name, state, excluded) => {
    const f = fixture();
    const view = startDraft(f);
    saveDraftApproval(f, { ...view, state: "approved", excludedItemRefs: ["task"] });
    expect(() => {
      saveDraftApproval(f, {
        ...view,
        state,
        ...(excluded === undefined ? {} : { excludedItemRefs: excluded }),
      });
    }).toThrow("identity conflict");
    expect(storedDraftApproval(f)).toMatchObject({ state: "approved", excludedItemRefs: ["task"] });
  });

  it.each(["pending", "claimed", "rejected", "expired", "revoked"] as const)(
    "refuses a deselection added when the approval becomes %s",
    (state) => {
      const f = fixture();
      const view = startDraft(f);
      expect(() => {
        saveDraftApproval(f, { ...view, state, excludedItemRefs: ["task"] });
      }).toThrow("identity conflict");
      expect(storedDraftApproval(f)).toMatchObject({ state: "pending" });
    },
  );

  it("refuses a deselection added after the approval was already recorded without one", () => {
    const f = fixture();
    const view = startDraft(f);
    saveDraftApproval(f, { ...view, state: "approved" });
    expect(() => {
      saveDraftApproval(f, { ...view, state: "claimed", excludedItemRefs: ["task"] });
    }).toThrow("identity conflict");
  });

  it.each([
    ["an unknown ref", ["ghost"]],
    ["a repeated ref", ["task", "task"]],
  ] as const)("refuses an approving deselection with %s", (_name, excluded) => {
    const f = fixture();
    const view = startDraft(f);
    expect(() => {
      saveDraftApproval(f, { ...view, state: "approved", excludedItemRefs: excluded });
    }).toThrow();
    expect(storedDraftApproval(f)).toMatchObject({ state: "pending" });
  });

  it("refuses a deselection on a first save and any other difference alongside it", () => {
    const f = fixture();
    f.store.updateChatToolTranscript(f.id, { kind: "started", call: draftCall }, "draft-first");
    const view = draftApproval(f);
    expect(() => {
      saveDraftApproval(f, { ...view, state: "approved", excludedItemRefs: ["task"] });
    }).toThrow("identity conflict");
    saveDraftApproval(f, view);
    expect(() => {
      saveDraftApproval(f, {
        ...view,
        state: "approved",
        excludedItemRefs: ["task"],
        expiresAt: 2001,
      });
    }).toThrow("identity conflict");
    expect(storedDraftApproval(f)).toMatchObject({ state: "pending" });
  });

  it("refuses a deselection on an operation that is not a backlog draft", () => {
    const f = fixture();
    const view = startWrite(f);
    expect(() => {
      saveApproval(f, { ...view, state: "approved", excludedItemRefs: ["task"] });
    }).toThrow();
  });
});

function observedMutationFixture(journaled = true): ReturnType<typeof fixture> & {
  intent: ChatToolMutationIntent;
} {
  const base = fixture();
  const turn = base.store.admitChatTurn("journal-projection-turn", {
    chatId: base.chatId,
    role: "user",
    content: "Synthetic mutation history",
    timestamp: 1001,
    runId: undefined,
    workflowId: undefined,
    workflowStatus: undefined,
    shortResult: undefined,
    taskType: undefined,
  });
  if (turn.kind !== "admitted" || turn.userMessage.canonicalTurnRef === undefined)
    throw new Error("Expected canonical turn");
  const f = { ...base, id: turn.userMessage.id };
  const view = startWrite(f);
  const intent: ChatToolMutationIntent = {
    invocationId: view.invocationId,
    chatId: f.chatId,
    userMessageId: f.id,
    turnRef: turn.userMessage.canonicalTurnRef,
    actorId: "private-actor",
    podId: view.podId,
    bindingGeneration: 1,
    credentialGeneration: 1,
    authorityDigest: "a".repeat(64),
    actionDigest: view.actionDigest,
    operation: view.operation,
    correlationId: "mutation-projection-proof",
  };
  const journal = f.store.chatToolMutations;
  if (journal === undefined) throw new Error("Missing mutation owner");
  if (journaled) journal.prepare(intent);
  return { ...f, intent };
}
function acknowledgeMutation(f: ReturnType<typeof observedMutationFixture>): void {
  const journal = f.store.chatToolMutations;
  if (journal === undefined) throw new Error("Missing mutation owner");
  expect(journal.beginDispatch(f.intent.invocationId, () => true)).toBe(true);
  journal.acknowledge(f.intent.invocationId, 201);
  journal.settle(f.intent.invocationId, "succeeded-unconfirmed");
}

function firstStoredExchange(f: ReturnType<typeof fixture>): ChatToolExchange | undefined {
  return f.store.findMessageById(f.id)?.toolTranscript?.exchanges[0];
}

describe("authoritative late mutation history", () => {
  it.each([
    { kind: "current", sourceDigest: undefined },
    { kind: "retired", sourceDigest: undefined },
    { kind: "current", sourceDigest: "a".repeat(64) },
    { kind: "retired", sourceDigest: "a".repeat(64) },
  ])(
    "recovers a late acknowledgement from its $kind contract and source $sourceDigest without a write approval",
    ({ kind, sourceDigest }) => {
      const f = observedMutationFixture(false);
      const current = contractApproval(f).operationBinding;
      const operationBinding =
        kind === "current" ? current : { ...current, contractDigest: "d".repeat(64) };
      if (f.intent.sourceKind === "configured-mcp") throw new TypeError("Expected Jira fixture");
      const intent = {
        ...f.intent,
        actionDigest: jiraOperationActionDigest(
          f.intent.operation,
          sha256Hex(canonicalise(mutationCall.arguments)),
          operationBinding,
          sourceDigest,
        ),
      };
      f.db.prepare("UPDATE chat_messages SET tool_transcript_json = NULL WHERE id = ?").run(f.id);
      f.store.updateChatToolTranscript(
        f.id,
        { kind: "started", call: mutationCall, operationBinding },
        "late-contract-proof",
      );
      if (sourceDigest !== undefined)
        f.store.updateChatToolTranscript(
          f.id,
          { kind: "write-prepared", callId: mutationCall.id, sourceDigest },
          "late-contract-proof",
        );
      const journal = f.store.chatToolMutations;
      if (journal === undefined) throw new TypeError("Missing mutation journal");
      journal.prepare(intent);
      expect(journal.beginDispatch(intent.invocationId, () => true)).toBe(true);
      f.db.prepare("UPDATE chat_messages SET client_turn_state = 'failed' WHERE id = ?").run(f.id);
      expect(firstStoredExchange(f)?.mutationOutcome).toBe("unknown");
      journal.acknowledge(intent.invocationId, 201);
      journal.settle(intent.invocationId, "succeeded");
      const exchange = firstStoredExchange(f);
      expect(exchange?.mutationOutcome).toBe("succeeded");
      expect(exchange?.approval).toBeUndefined();
      expect(exchange?.result).toBeUndefined();
      expect(exchange).not.toHaveProperty("operationBinding");
      expect(exchange).not.toHaveProperty("sourceDigest");
    },
  );

  // The journal commits before any dispatch, so a call it never saw cannot have reached the source:
  // a card that was never decided must not read as a change that may have been applied.
  it("reports a reviewed call the journal never saw as not sent once its turn has ended", () => {
    const f = observedMutationFixture(false);
    const outcome = (): unknown =>
      f.store.findMessageById(f.id)?.toolTranscript?.exchanges[0]?.mutationOutcome;
    expect(outcome()).toBeUndefined();
    f.db.prepare("UPDATE chat_messages SET client_turn_state = 'failed' WHERE id = ?").run(f.id);
    expect(outcome()).toBe("not-dispatched");
    const event = f.logs.events.find((entry) => entry.op === "chat.tool-mutation.projected");
    expect(formatActivityLogProofLine(event ?? {})).not.toContain(f.id);
  });
  it("keeps an ended turn's dispatched call unknown, whatever the card says", () => {
    const f = observedMutationFixture();
    const journal = f.store.chatToolMutations;
    if (journal === undefined) throw new Error("Missing mutation owner");
    expect(journal.beginDispatch(f.intent.invocationId, () => true)).toBe(true);
    f.db.prepare("UPDATE chat_messages SET client_turn_state = 'failed' WHERE id = ?").run(f.id);
    expect(f.store.findMessageById(f.id)?.toolTranscript?.exchanges[0]?.mutationOutcome).toBe(
      "unknown",
    );
  });
  it("keeps an active prepared mutation pending instead of claiming no effect", () => {
    const f = observedMutationFixture();
    expect(
      f.store.findMessageById(f.id)?.toolTranscript?.exchanges[0]?.mutationOutcome,
    ).toBeUndefined();
  });
  it("recovers a known acknowledgement even if the process never persisted a catalog result", () => {
    const f = observedMutationFixture();
    acknowledgeMutation(f);
    const exchange = f.store.findMessageById(f.id)?.toolTranscript?.exchanges[0];
    expect(exchange?.mutationOutcome).toBe("succeeded-unconfirmed");
    expect(exchange?.result).toBeUndefined();
    const event = f.logs.events.find((entry) => entry.op === "chat.tool-mutation.projected");
    const line = formatActivityLogProofLine(event ?? {});
    expectActivityLogProof("chat.tool-mutation.projected.line", line);
    expect(line).not.toMatch(/SYN-1|private-actor|comment/);
    expect(line).not.toContain(f.id);
    expect(analyzeLogText(line).timelines).toMatchObject([
      {
        correlationId: "mutation-projection-proof",
        lines: [{ op: "chat.tool-mutation.projected" }],
      },
    ]);
  });
  // The projection is never persisted, so a polling client re-derives it on every read; the
  // observation is evidence once, not once per poll.
  it("records a projected outcome once however often the message is read", () => {
    const f = observedMutationFixture();
    const journal = f.store.chatToolMutations;
    if (journal === undefined) throw new Error("Missing mutation owner");
    expect(journal.beginDispatch(f.intent.invocationId, () => true)).toBe(true);
    journal.acknowledge(f.intent.invocationId, 201);
    for (let read = 0; read < 25; read++)
      expect(f.store.findMessageById(f.id)?.toolTranscript?.exchanges[0]?.mutationOutcome).toBe(
        "succeeded-unconfirmed",
      );
    const projected = (): number =>
      f.logs.events.filter((entry) => entry.op === "chat.tool-mutation.projected").length;
    expect(projected()).toBe(1);
    journal.settle(f.intent.invocationId, "succeeded");
    for (let read = 0; read < 25; read++)
      expect(f.store.findMessageById(f.id)?.toolTranscript?.exchanges[0]?.mutationOutcome).toBe(
        "succeeded",
      );
    expect(projected()).toBe(2);
  });
  it.each([
    ["action_digest", "d".repeat(64)],
    ["invocation_id", "other-invocation"],
    ["user_message_id", null],
    ["authority_digest", "g".repeat(64)],
    ["actor_id", "/"],
    ["correlation_id", "private-correlation-canary/invalid"],
    ["operation", "jira.edit"],
  ])("does not attach a mismatched or corrupt journal %s to history", (column, value) => {
    const f = observedMutationFixture();
    acknowledgeMutation(f);
    f.db
      .prepare(`UPDATE chat_tool_mutations SET ${column} = ? WHERE invocation_id = ?`)
      .run(value, f.intent.invocationId);
    expect(
      f.store.findMessageById(f.id)?.toolTranscript?.exchanges[0]?.mutationOutcome,
    ).toBeUndefined();
  });
});

it("retains both source disclosures and upgrades a legacy single disclosure without loss", () => {
  const { store, db, id, chatId } = fixture();
  const jira = {
    kind: "jira-chat-read",
    grantId: "jira-grant",
    chatId,
    podId: "pod-1",
    bindingGeneration: 1,
    authenticationGeneration: 1,
    state: "granted",
    disclosureVersion: "jira-chat-read-v1",
    requestedAt: 1000,
    expiresAt: 2000,
  } as const;
  const mcp = {
    kind: "mcp-chat-read",
    grantId: "mcp-grant",
    chatId,
    configurationDigest: "c".repeat(64),
    state: "pending",
    disclosureVersion: "mcp-chat-read-v1",
    requestedAt: 1000,
    expiresAt: 2000,
  } as const;
  db.prepare("UPDATE chat_messages SET tool_transcript_json = ? WHERE id = ?").run(
    JSON.stringify({ schemaVersion: 1, exchanges: [], readGrant: jira }),
    id,
  );
  store.updateChatToolTranscript(id, { kind: "read-consent", grant: mcp }, "mixed-consent");
  expect(store.findMessageById(id)?.toolTranscript?.readGrants).toEqual([jira, mcp]);
  const granted = { ...mcp, state: "granted" } as const;
  store.updateChatToolTranscript(id, { kind: "read-consent", grant: granted }, "mixed-consent");
  const transcript = store.findMessageById(id)?.toolTranscript;
  expect(transcript?.readGrants).toEqual([jira, granted]);
  expect(transcript?.readGrant).toEqual(granted);
});

describe("transcript byte reservation (#4175)", () => {
  it("reserves at least a worst-case stored exchange", () => {
    const maxResultBytes = 262_144;
    const descriptor = {
      toolRef: { canonicalId: "keiko.jira.search", contractVersion: 1 },
      bounds: { maxArgumentBytes: 262_144, maxResultBytes, maxResultCount: 1, maxDurationMs: 1 },
      inputSchema: { description: "s".repeat(8_192) },
    } as unknown as ToolDescriptor;
    const largeCall = { ...call, arguments: { jql: '"'.repeat(100_000) } };
    const stored = {
      call: largeCall,
      result: { ...result(), data: { text: "x".repeat(maxResultBytes - 16) } },
      resultBinding: { descriptor, projectionDigest: "c".repeat(64) },
      approval: {
        ...approval({ id: "m", chatId: "c" } as ReturnType<typeof fixture>),
        excludedItemRefs: Array.from({ length: 32 }, (_, index) => `ref-${String(index)}`),
      },
      mutationOutcome: "unknown",
    };
    expect(Buffer.byteLength(JSON.stringify(stored))).toBeLessThanOrEqual(
      chatToolExchangeReservation(largeCall, descriptor),
    );
    // Reads at the full result bound fit far fewer than the admitted calls when every result is
    // as large as its bound, so such a turn ends as budget-exhausted before persistence could
    // refuse a started call; small results settle their reservation and admit many more.
    const fitting = Math.floor(
      (CHAT_TOOL_TRANSCRIPT_MAX_BYTES - CHAT_TOOL_TRANSCRIPT_BASE_BYTES) /
        chatToolExchangeReservation(call, descriptor),
    );
    expect(fitting).toBeGreaterThan(0);
    expect(fitting).toBeLessThan(CHAT_TOOL_TURN_BUDGET.maxToolCalls);
  });
});

function interruptedDraftReceipt(): {
  result: ToolResultEnvelope;
  binding: ToolResultValidationBinding;
} {
  const descriptor = JIRA_MUTATION_DECLARATIONS.find(
    (tool) => tool.name === "jira.draft",
  )?.descriptor;
  if (descriptor === undefined) throw new TypeError("Missing draft descriptor");
  const terminal = validateToolResultEnvelope({
    ...result(),
    status: "timeout",
    reason: "deadline-exceeded",
    effectStarted: true,
    toolRef: descriptor.toolRef,
    projectionDigest: "c".repeat(64),
  });
  if (terminal.projectionDigest === null) throw new TypeError("Missing fixture digest");
  const binding = { descriptor, projectionDigest: terminal.projectionDigest };
  return { result: validateToolResultEnvelope(terminal, binding), binding };
}
const DRAFT_PROGRESS = {
  outcome: "unknown",
  items: [{ ref: "epic", state: "uncertain", issueKey: "SYN-1", messages: ["private-token"] }],
};
describe("interrupted draft receipt retention", () => {
  it("retains the bound acknowledgement through the credential floor without changing timeout or audit privacy", () => {
    const f = fixture();
    startDraft(f);
    const terminal = interruptedDraftReceipt();
    const update = {
      kind: "settled" as const,
      callId: draftCall.id,
      ...terminal,
      mutationOutcome: "succeeded-unconfirmed" as const,
      draftProgress: DRAFT_PROGRESS,
    };
    f.store.updateChatToolTranscript(f.id, update, "draft-receipt-proof");
    const saved = f.store.findMessageById(f.id)?.toolTranscript?.exchanges[0];
    expect(saved).toMatchObject({
      result: { status: "timeout", data: null },
      mutationOutcome: "succeeded-unconfirmed",
      draftProgress: {
        outcome: "unknown",
        items: [{ ref: "epic", state: "uncertain", issueKey: "SYN-1", messages: ["[REDACTED]"] }],
      },
    });
    expect(f.logs.lines().join("\n")).not.toMatch(/SYN-1|private-token/);
    expect(
      f.logs.events.filter((event) => event.op === "chat.tool-transcript.updated").at(-1),
    ).toMatchObject({ extra: { draftReceiptCount: 1 } });
    // A duplicate settlement is allowed; it cannot replace known keys or drop the receipt.
    f.store.updateChatToolTranscript(f.id, update, "draft-receipt-duplicate");
    expect(() => {
      f.store.updateChatToolTranscript(
        f.id,
        {
          ...update,
          draftProgress: {
            ...DRAFT_PROGRESS,
            items: [{ ref: "epic", state: "created", issueKey: "SYN-2" }],
          },
        },
        "draft-receipt-conflict",
      );
    }).toThrow("identity conflict");
    const { draftProgress: _progress, ...withoutProgress } = update;
    expect(() => {
      f.store.updateChatToolTranscript(f.id, withoutProgress, "draft-receipt-drop");
    }).toThrow();
  });
  it("refuses draft progress attached to a different stored tool call", () => {
    const f = fixture();
    f.store.updateChatToolTranscript(f.id, { kind: "started", call }, "foreign-call-started");
    expect(() => {
      f.store.updateChatToolTranscript(
        f.id,
        {
          kind: "settled",
          callId: call.id,
          ...interruptedDraftReceipt(),
          mutationOutcome: "succeeded-unconfirmed",
          draftProgress: DRAFT_PROGRESS,
        },
        "foreign-call-receipt",
      );
    }).toThrow();
    const saved = f.store.findMessageById(f.id)?.toolTranscript?.exchanges[0];
    expect(saved?.call).toEqual(call);
    expect(saved?.result).toBeUndefined();
    expect(saved?.draftProgress).toBeUndefined();
  });
  it.each([
    "wrong-tool",
    "missing-binding",
    "no-effect",
    "not-dispatched",
    "bad-schema",
    "oversized",
  ] as const)("refuses %s receipt data instead of broadening a catalog result", (kind) => {
    const f = fixture();
    startDraft(f);
    const terminal = interruptedDraftReceipt();
    const candidate = {
      kind: "settled" as const,
      callId: draftCall.id,
      ...terminal,
      mutationOutcome: "succeeded-unconfirmed" as const,
      draftProgress: DRAFT_PROGRESS,
    };
    const bad: unknown =
      kind === "wrong-tool"
        ? {
            ...candidate,
            result: {
              ...terminal.result,
              toolRef: { canonicalId: "keiko.jira.comment", contractVersion: 3 },
            },
          }
        : kind === "missing-binding"
          ? { ...candidate, binding: undefined }
          : kind === "no-effect"
            ? { ...candidate, result: { ...terminal.result, effectStarted: false } }
            : kind === "not-dispatched"
              ? { ...candidate, mutationOutcome: "not-dispatched" }
              : kind === "bad-schema"
                ? { ...candidate, draftProgress: { outcome: "invented" } }
                : {
                    ...candidate,
                    draftProgress: { outcome: "unknown", guidance: "x".repeat(300000) },
                  };
    expect(() => {
      f.store.updateChatToolTranscript(f.id, bad as typeof candidate, "draft-receipt-refusal");
    }).toThrow();
    expect(f.store.findMessageById(f.id)?.toolTranscript?.exchanges[0]?.result).toBeUndefined();
  });
});

function contractApproval(f: ReturnType<typeof fixture>): {
  approval: ChatToolWriteApprovalView;
  operationBinding: NonNullable<ReturnType<typeof jiraOperationBindingForTool>>;
} {
  const view = approval(f);
  const operationBinding = jiraOperationBindingForTool(view.operation);
  if (operationBinding === undefined) throw new TypeError("Missing operation contract");
  const intent = jiraChatWriteAction({
    actionId: view.invocationId,
    idempotencyKey: "synthetic-contract-approval",
    tool: view.operation,
    argumentsDigest: sha256Hex(canonicalise(mutationCall.arguments)),
    operationBinding,
  });
  if (intent === undefined) throw new TypeError("Missing governed write intent");
  return { approval: { ...view, actionDigest: intent.actionDigest }, operationBinding };
}

describe("persisted connector operation approval contracts", () => {
  it("captures a read with its schema snapshot and refuses write metadata or an effect claim", () => {
    const f = fixture();
    const contract = jiraOperationForTool("jira.projects");
    if (contract === undefined) throw new Error("Expected read contract");
    const projection = managedCatalogProjection(
      [{ name: "jira.projects", alias: "jira_projects" }],
      [contract.declaration],
      { id: "read-capture-fixture", version: 1 },
      0,
    );
    const binding = {
      descriptor: contract.declaration.descriptor,
      projectionDigest: projection.projectionDigest,
    };
    const call = { id: "mcp-read-synthetic", name: "jira_projects", arguments: {} };
    const data = {
      outcome: "succeeded",
      items: [],
      startAt: 0,
      total: 0,
      operationBinding: contract.binding,
    };
    const result = validateToolResultEnvelope(
      {
        schemaVersion: 1,
        invocationId: call.id,
        toolRef: binding.descriptor.toolRef,
        projectionDigest: binding.projectionDigest,
        status: "completed",
        reason: "none",
        effectStarted: false,
        data,
        page: { truncated: false, reason: "none", cursor: null },
        metrics: {
          inputBytes: 2,
          outputBytes: Buffer.byteLength(JSON.stringify(data)),
          resultCount: 0,
          durationMs: 0,
        },
      },
      binding,
    );
    const captured = { kind: "captured", call, result, binding } as const;
    f.store.updateChatToolTranscript(f.id, captured, "native-read");
    expect(f.store.findMessageById(f.id)?.toolTranscript?.exchanges).toEqual([{ call, result }]);
    expect(() => {
      f.store.updateChatToolTranscript(
        f.id,
        {
          ...captured,
          mutationOutcome: "succeeded",
        },
        "native-read",
      );
    }).toThrow();
    expect(() => {
      f.store.updateChatToolTranscript(
        f.id,
        {
          ...captured,
          operationBinding: contract.binding,
        },
        "native-read",
      );
    }).toThrow();
    expect(() => {
      f.store.updateChatToolTranscript(
        f.id,
        {
          ...captured,
          result: { ...result, effectStarted: true },
        },
        "native-read",
      );
    }).toThrow();
    expect(() => {
      f.store.updateChatToolTranscript(
        f.id,
        {
          ...captured,
          call: { ...call, name: "jira_guessed" },
        },
        "native-read",
      );
    }).toThrow();
    expect(chatToolTranscriptOccupancy(f.db, f.id).exchangeCount).toBe(1);
  });

  it("captures a native result atomically with its private snapshot and no intermediate start", () => {
    const f = fixture();
    const contract = jiraOperationForTool("jira.comment");
    const prior = mutationResult();
    if (contract === undefined || prior.projectionDigest === null)
      throw new Error("Expected snapshot");
    const binding = {
      descriptor: contract.declaration.descriptor,
      projectionDigest: prior.projectionDigest,
    };
    const nativeCall = { ...mutationCall, id: "mcp-synthetic-native-call" };
    const result = validateToolResultEnvelope(
      { ...prior, invocationId: nativeCall.id, toolRef: binding.descriptor.toolRef },
      binding,
    );
    const captured = {
      kind: "captured",
      call: nativeCall,
      result,
      binding,
      nativeArgumentsDigest: sha256Hex(canonicalise(nativeCall.arguments)),
      operationBinding: contract.binding,
      mutationOutcome: "not-dispatched",
    } as const;
    f.store.updateChatToolTranscript(f.id, captured, "native-result");
    const stored = f.store.findMessageById(f.id)?.toolTranscript?.exchanges[0];
    expect(stored).toMatchObject({ call: nativeCall, result, mutationOutcome: "not-dispatched" });
    expect(stored).not.toHaveProperty("operationBinding");
    expect(stored).not.toHaveProperty("resultBinding");
    expect(stored).not.toHaveProperty("nativeArgumentsDigest");
    expect(chatToolTranscriptOccupancy(f.db, f.id)).toEqual({
      exchangeCount: 1,
      bytes: Buffer.byteLength(
        String(
          f.db
            .prepare("SELECT tool_transcript_json AS json FROM chat_messages WHERE id=?")
            .get(f.id)?.json,
        ),
      ),
    });
    expect(
      f.logs.events
        .filter((event) => event.op === "chat.tool-transcript.updated")
        .map((event) => event.extra?.phase),
    ).toEqual(["captured"]);
    expect(() => {
      f.store.updateChatToolTranscript(
        f.id,
        {
          ...captured,
          call: { ...mutationCall, id: "invalid-capture" },
          result: {
            ...result,
            status: "failed",
            reason: "provider-reported-error",
            page: null,
            data: { unexpected: "private-token" },
          } satisfies ToolResultEnvelope,
        },
        "native-result",
      );
    }).toThrow();
    expect(f.store.findMessageById(f.id)?.toolTranscript?.exchanges).toHaveLength(1);
    expect(JSON.stringify(f.logs.events)).not.toContain("private-token");
    expect(() => {
      f.store.updateChatToolTranscript(
        f.id,
        {
          kind: "captured",
          call: nativeCall,
          result,
          binding,
        },
        "native-result",
      );
    }).toThrow();
  });

  it.each(["jira.create-project", "jira.update-project"] as const)(
    "binds a hyphenated project operation to its normalized call alias: %s",
    (operation) => {
      const f = fixture();
      const projectCall = {
        id: "project-call",
        name: operation.replace(/[.-]/gu, "_"),
        arguments: { projectIdOrKey: "SYN", name: "Updated" },
      };
      const operationBinding = jiraOperationBindingForTool(operation);
      if (operationBinding === undefined) throw new TypeError("Missing project contract");
      const view = {
        ...approval(f),
        operation,
        invocationId: sha256Hex(canonicalise({ messageId: f.id, callId: projectCall.id })),
        actionDigest: jiraOperationActionDigest(
          operation,
          sha256Hex(canonicalise(projectCall.arguments)),
          operationBinding,
        ),
      };
      f.store.updateChatToolTranscript(
        f.id,
        { kind: "started", call: projectCall, operationBinding },
        "project-alias",
      );
      f.store.updateChatToolTranscript(
        f.id,
        { kind: "write-approval", callId: projectCall.id, approval: view },
        "project-alias",
      );
      expect(f.store.findMessageById(f.id)?.toolTranscript?.exchanges[0]?.approval).toEqual(view);
    },
  );

  it("pins the prepared source before approval and keeps it private across history reads", () => {
    const f = fixture();
    const bound = contractApproval(f);
    const sourceDigest = "a".repeat(64);
    f.store.updateChatToolTranscript(
      f.id,
      { kind: "started", call: mutationCall, operationBinding: bound.operationBinding },
      "source-proof",
    );
    const prepared = { kind: "write-prepared" as const, callId: mutationCall.id, sourceDigest };
    f.store.updateChatToolTranscript(f.id, prepared, "source-proof");
    f.store.updateChatToolTranscript(f.id, prepared, "source-proof");
    const reviewed = {
      ...bound.approval,
      actionDigest: jiraOperationActionDigest(
        bound.approval.operation,
        sha256Hex(canonicalise(mutationCall.arguments)),
        bound.operationBinding,
        sourceDigest,
      ),
    };
    f.store.updateChatToolTranscript(
      f.id,
      { kind: "write-approval", callId: mutationCall.id, approval: reviewed },
      "source-proof",
    );
    const exchange = f.store.findMessageById(f.id)?.toolTranscript?.exchanges[0];
    expect(exchange?.approval).toEqual(reviewed);
    expect(exchange).not.toHaveProperty("sourceDigest");
    expect(() => {
      f.store.updateChatToolTranscript(
        f.id,
        { ...prepared, sourceDigest: "b".repeat(64) },
        "source-proof",
      );
    }).toThrow();
    const row = f.db
      .prepare("SELECT tool_transcript_json AS json FROM chat_messages WHERE id = ?")
      .get(f.id) as { json: string };
    const stored = JSON.parse(row.json) as { exchanges: { sourceDigest: string }[] };
    expect(stored.exchanges[0]?.sourceDigest).toBe(sourceDigest);
    if (stored.exchanges[0] === undefined) throw new TypeError("Missing exchange");
    stored.exchanges[0].sourceDigest = "b".repeat(64);
    f.db
      .prepare("UPDATE chat_messages SET tool_transcript_json = ? WHERE id = ?")
      .run(JSON.stringify(stored), f.id);
    expect(() => f.store.findMessageById(f.id)).toThrow();
  });

  it.each(["approved", "settled", "foreign", "unbound", "malformed"] as const)(
    "refuses a source snapshot that is %s before it can change reviewed history",
    (kind) => {
      const f = fixture();
      const bound = contractApproval(f);
      const ownCall =
        kind === "foreign" ? { ...mutationCall, name: "mcp_synthetic_write" } : mutationCall;
      f.store.updateChatToolTranscript(
        f.id,
        {
          kind: "started",
          call: ownCall,
          ...(kind === "foreign" || kind === "unbound"
            ? {}
            : { operationBinding: bound.operationBinding }),
        },
        "source-refusal",
      );
      if (kind === "approved")
        f.store.updateChatToolTranscript(
          f.id,
          { kind: "write-approval", callId: mutationCall.id, approval: bound.approval },
          "source-refusal",
        );
      if (kind === "settled")
        f.store.updateChatToolTranscript(
          f.id,
          { kind: "settled", callId: mutationCall.id, result: result() },
          "source-refusal",
        );
      expect(() => {
        f.store.updateChatToolTranscript(
          f.id,
          {
            kind: "write-prepared",
            callId: mutationCall.id,
            sourceDigest: kind === "malformed" ? "invalid" : "a".repeat(64),
          },
          "source-refusal",
        );
      }).toThrow();
    },
  );

  it("pins the write contract before its first approval and refuses replacement or omission", () => {
    const f = fixture();
    const bound = contractApproval(f);
    const start = {
      kind: "started" as const,
      call: mutationCall,
      operationBinding: bound.operationBinding,
    };
    f.store.updateChatToolTranscript(f.id, start, "captured-contract");
    f.store.updateChatToolTranscript(f.id, start, "captured-contract");
    expect(() => {
      f.store.updateChatToolTranscript(
        f.id,
        { kind: "started", call: mutationCall },
        "captured-contract",
      );
    }).toThrow("Tool call identity conflict");
    const operationBinding = { ...bound.operationBinding, contractDigest: "e".repeat(64) };
    expect(() => {
      f.store.updateChatToolTranscript(
        f.id,
        {
          kind: "write-approval",
          callId: mutationCall.id,
          operationBinding,
          approval: {
            ...bound.approval,
            actionDigest: jiraOperationActionDigest(
              bound.approval.operation,
              sha256Hex(canonicalise(mutationCall.arguments)),
              operationBinding,
            ),
          },
        },
        "captured-contract",
      );
    }).toThrow("Tool approval identity conflict");
  });

  it("preserves the external MCP approval digest without accepting a Jira snapshot", () => {
    const f = fixture();
    const mcpCall = { ...mutationCall, name: "mcp_synthetic_write" };
    const identity = mcpChatWriteAction({
      actionId: sha256Hex(canonicalise({ messageId: f.id, callId: mcpCall.id })),
      idempotencyKey: "external-approval",
      name: mcpCall.name,
      serverName: "synthetic",
      toolName: "write",
      risk: "write",
      argumentsDigest: sha256Hex(canonicalise(mcpCall.arguments)),
    });
    const view = approval(f);
    const mcpApproval = {
      kind: "mcp-chat-write" as const,
      approvalId: view.approvalId,
      chatId: f.chatId,
      configurationDigest: "c".repeat(64),
      requestedAt: view.requestedAt,
      expiresAt: view.expiresAt,
      state: view.state,
      ...identity,
    };
    f.store.updateChatToolTranscript(f.id, { kind: "started", call: mcpCall }, "mcp-proof");
    const update = { kind: "write-approval" as const, callId: mcpCall.id, approval: mcpApproval };
    f.store.updateChatToolTranscript(f.id, update, "mcp-proof");
    expect(f.store.findMessageById(f.id)?.toolTranscript?.exchanges[0]?.approval).toEqual(
      mcpApproval,
    );
    expect(() => {
      f.store.updateChatToolTranscript(
        f.id,
        {
          ...update,
          operationBinding: contractApproval(f).operationBinding,
        },
        "mcp-proof",
      );
    }).toThrow("Tool approval identity conflict");
  });

  it.each([
    ["github_write", "github.update-issue", true],
    ["github_write", "github_update_issue", true],
    ["github_write", "github.create-issue", false],
    ["github_write", "github_update-issue", false],
    ["github_update_issue", "github.update-issue", false],
  ] as const)(
    "binds the everyday confirmation to its exact dispatcher and operation",
    (name, requested, accepts) => {
      const f = fixture();
      const operation = "github.update-issue";
      const call = {
        id: "github-write-call",
        name,
        arguments: { operation: requested, number: 7, state: "closed" },
      };
      const githubMutation = {
        operation,
        repository: "fixture/selected",
        repositoryId: 7,
      } as const;
      const proof: GitHubApprovalView = {
        kind: "mcp-chat-write",
        approvalId: "github-write-approval",
        chatId: f.chatId,
        configurationDigest: "a".repeat(64),
        invocationId: sha256Hex(canonicalise({ messageId: f.id, callId: call.id })),
        operation,
        githubMutation,
        actionDigest: gitHubMutationApprovalDigest(
          sha256Hex(canonicalise(call.arguments)),
          githubMutation,
        ),
        state: "pending",
        requestedAt: 1000,
        expiresAt: 2000,
      };
      f.store.updateChatToolTranscript(f.id, { kind: "started", call }, "github-proof");
      const save = (): void => {
        f.store.updateChatToolTranscript(
          f.id,
          { kind: "write-approval", callId: call.id, approval: proof },
          "github-proof",
        );
      };
      if (!accepts) {
        expect(save).toThrow("Tool approval identity conflict");
        return;
      }
      save();
      expect(f.store.findMessageById(f.id)?.toolTranscript?.exchanges[0]?.approval).toEqual(proof);
    },
  );

  it("retains the exact GitHub confirmation on the original tool call", () => {
    const { proof, save, observed } = gitHubApprovalFixture();
    const changed = {
      ...proof,
      githubReview: { ...proof.githubReview, body: "Changed synthetic review" },
    };
    expect(() => {
      save(changed);
    }).toThrow("Tool approval identity conflict");
    save(proof);
    expect(observed()).toEqual(proof);
  });

  it("persists the no-write receipt when a pending GitHub confirmation is withdrawn", () => {
    const { proof, save, observed } = gitHubApprovalFixture();
    const revoked = { ...proof, state: "revoked", revokedBeforeClaim: true } as const;
    save(proof);
    save(revoked);
    save(revoked);
    expect(() => {
      save({ ...proof, state: "revoked" });
    }).toThrow("Tool approval identity conflict");
    expect(observed()).toEqual(revoked);
  });

  it.each(["approved", "claimed"] as const)(
    "refuses a no-write receipt after a GitHub confirmation was %s",
    (state) => {
      const { proof, save, observed } = gitHubApprovalFixture();
      save(proof);
      save({ ...proof, state });
      expect(() => {
        save({ ...proof, state: "revoked", revokedBeforeClaim: true });
      }).toThrow("Tool approval identity conflict");
      const revoked = { ...proof, state: "revoked" } as const;
      save(revoked);
      expect(observed()).toEqual(revoked);
    },
  );

  it("refuses a GitHub no-write receipt without a recorded request", () => {
    const { proof, save, observed } = gitHubApprovalFixture();
    expect(() => {
      save({ ...proof, state: "revoked", revokedBeforeClaim: true });
    }).toThrow("Tool approval identity conflict");
    expect(observed()).toBeUndefined();
  });

  it("saves a current contract-bound approval and keeps its binding private across state transitions", () => {
    const f = fixture();
    const bound = contractApproval(f);
    f.store.updateChatToolTranscript(
      f.id,
      { kind: "started", call: mutationCall },
      "contract-proof",
    );
    const update = { kind: "write-approval" as const, callId: mutationCall.id, ...bound };
    f.store.updateChatToolTranscript(f.id, update, "contract-proof");
    expect(f.store.findMessageById(f.id)?.toolTranscript?.exchanges[0]?.approval).toEqual(
      bound.approval,
    );
    expect(f.store.findMessageById(f.id)?.toolTranscript?.exchanges[0]).not.toHaveProperty(
      "operationBinding",
    );
    saveApproval(f, { ...bound.approval, state: "expired" });
    expect(f.store.findMessageById(f.id)?.toolTranscript?.exchanges[0]?.approval?.state).toBe(
      "expired",
    );
    const row = f.db
      .prepare("SELECT tool_transcript_json AS json FROM chat_messages WHERE id = ?")
      .get(f.id) as { json: string };
    expect(JSON.parse(row.json)).toMatchObject({
      exchanges: [{ operationBinding: bound.operationBinding }],
    });
  });

  it("reads legacy approval history without giving it a current operation binding", () => {
    const f = fixture();
    const view = startWrite(f);
    expect(f.store.findMessageById(f.id)?.toolTranscript?.exchanges[0]?.approval).toEqual(view);
    expect(view.actionDigest).not.toBe(contractApproval(f).approval.actionDigest);
  });

  it("reads a retired contract snapshot while the write owner refuses it for execution", () => {
    const f = fixture();
    const bound = contractApproval(f);
    const operationBinding = { ...bound.operationBinding, contractDigest: "d".repeat(64) };
    const argumentsDigest = sha256Hex(canonicalise(mutationCall.arguments));
    const historical = {
      ...bound.approval,
      actionDigest: jiraOperationActionDigest(
        bound.approval.operation,
        argumentsDigest,
        operationBinding,
      ),
      state: "expired" as const,
    };
    f.db.prepare("UPDATE chat_messages SET tool_transcript_json = ? WHERE id = ?").run(
      JSON.stringify({
        schemaVersion: 1,
        exchanges: [
          {
            call: mutationCall,
            approval: historical,
            operationBinding: operationBinding,
          },
        ],
      }),
      f.id,
    );
    expect(f.store.findMessageById(f.id)?.toolTranscript?.exchanges[0]?.approval).toEqual(
      historical,
    );
    expect(
      jiraChatWriteAction({
        actionId: historical.invocationId,
        idempotencyKey: "retired-contract",
        tool: historical.operation,
        argumentsDigest,
        operationBinding,
      }),
    ).toBeUndefined();
  });

  it.each(["missing", "digest", "identity", "extra-field"] as const)(
    "refuses a stored approval with a %s contract snapshot",
    (kind) => {
      const f = fixture();
      const bound = contractApproval(f);
      const changed =
        kind === "missing"
          ? undefined
          : kind === "digest"
            ? { ...bound.operationBinding, contractDigest: "e".repeat(64) }
            : kind === "identity"
              ? { ...bound.operationBinding, identity: "POST /retired" }
              : { ...bound.operationBinding, endpoint: "untrusted" };
      f.db.prepare("UPDATE chat_messages SET tool_transcript_json = ? WHERE id = ?").run(
        JSON.stringify({
          schemaVersion: 1,
          exchanges: [
            {
              call: mutationCall,
              approval: bound.approval,
              operationBinding: changed,
            },
          ],
        }),
        f.id,
      );
      expect(() => f.store.findMessageById(f.id)).toThrow("Stored Chat tool transcript is invalid");
    },
  );

  it("does not replace the contract snapshot of an existing approval", () => {
    const f = fixture();
    const bound = contractApproval(f);
    f.store.updateChatToolTranscript(
      f.id,
      { kind: "started", call: mutationCall },
      "contract-proof",
    );
    const update = { kind: "write-approval" as const, callId: mutationCall.id, ...bound };
    f.store.updateChatToolTranscript(f.id, update, "contract-proof");
    const operationBinding = { ...bound.operationBinding, contractDigest: "e".repeat(64) };
    expect(() => {
      f.store.updateChatToolTranscript(
        f.id,
        {
          ...update,
          operationBinding,
          approval: {
            ...bound.approval,
            state: "approved",
            actionDigest: jiraOperationActionDigest(
              bound.approval.operation,
              sha256Hex(canonicalise(mutationCall.arguments)),
              operationBinding,
            ),
          },
        },
        "contract-proof",
      );
    }).toThrow("Tool approval identity conflict");
    expect(f.store.findMessageById(f.id)?.toolTranscript?.exchanges[0]?.approval).toEqual(
      bound.approval,
    );
  });
});

describe("private Jira input transcript ownership", () => {
  const inputCall = {
    id: "private-input-call",
    name: "jira_login",
    arguments: { expectedActorKey: "actor-key" },
  };
  const awaiting = {
    requestId: `jhi_${"a".repeat(64)}`,
    revision: "12345678-1234-4123-8123-123456789abc",
    purpose: "login" as const,
    state: "awaiting-input" as const,
    expiresAt: 100000,
    fields: ["password" as const],
    optionalFields: [],
  };
  it("retains only closed metadata and prevents replacing a ready input or reviving cancellation", () => {
    const { store, id } = fixture();
    store.updateChatToolTranscript(id, { kind: "started", call: inputCall }, "private-input-proof");
    const update = (
      view: import("@oscharko-dev/keiko-contracts/runtime/atlassian-connectors").JiraHumanInputView,
    ): void => {
      store.updateChatToolTranscript(
        id,
        { kind: "human-input", callId: inputCall.id, view },
        "private-input-proof",
      );
    };
    update(awaiting);
    const ready = {
      ...awaiting,
      state: "ready" as const,
      revision: "87654321-1234-4123-8123-123456789abc",
    };
    update(ready);
    expect(() => {
      update({ ...ready, revision: awaiting.revision });
    }).toThrow();
    expect(() => {
      update({ ...ready, requestId: `jhi_${"b".repeat(64)}` });
    }).toThrow();
    expect(() => {
      update({ ...ready, expiresAt: ready.expiresAt + 1 });
    }).toThrow();
    const cancelled = { ...ready, state: "cancelled" as const };
    update(cancelled);
    expect(() => {
      update(ready);
    }).toThrow();
    expect(store.findMessageById(id)?.toolTranscript?.exchanges[0]?.humanInput).toEqual(cancelled);
  });
  it("rejects secret-bearing extras and metadata attached to another operation", () => {
    const { store, id } = fixture();
    store.updateChatToolTranscript(id, { kind: "started", call: inputCall }, "private-input-proof");
    for (const view of [
      { ...awaiting, values: { password: "synthetic-never-store" } },
      { ...awaiting, purpose: "validate-license", fields: ["license"] },
    ]) {
      expect(() => {
        store.updateChatToolTranscript(
          id,
          { kind: "human-input", callId: inputCall.id, view: view as typeof awaiting },
          "private-input-proof",
        );
      }).toThrow();
    }
    expect(JSON.stringify(store.findMessageById(id)?.toolTranscript)).not.toContain(
      "synthetic-never-store",
    );
  });
  it("retains a pending native identity without fabricating a result and settles only that exact call", () => {
    const f = fixture();
    const contract = jiraOperationForTool("jira.login");
    if (contract === undefined) throw new TypeError("Missing private login contract");
    const nativeCall = { ...inputCall, id: "mcp-private-input-call" };
    const digest = sha256Hex(canonicalise(nativeCall.arguments));
    const started = {
      kind: "started",
      call: nativeCall,
      operationBinding: contract.binding,
      nativeArgumentsDigest: digest,
    } as const;
    f.store.updateChatToolTranscript(f.id, started, "coding-private-input");
    f.store.updateChatToolTranscript(
      f.id,
      { kind: "human-input", callId: nativeCall.id, view: awaiting },
      "coding-private-input",
    );
    const pending = f.store.findMessageById(f.id)?.toolTranscript?.exchanges[0];
    expect(pending).toMatchObject({ call: nativeCall, humanInput: awaiting });
    expect(pending).not.toHaveProperty("result");
    expect(pending).not.toHaveProperty("mutationOutcome");
    const projection = managedCatalogProjection(
      [{ name: "jira.login", alias: "jira_login" }],
      [contract.declaration],
      { id: "pending-input-fixture", version: 1 },
      0,
    );
    const binding = {
      descriptor: contract.declaration.descriptor,
      projectionDigest: projection.projectionDigest,
    };
    const completed = validateToolResultEnvelope(
      {
        ...result(),
        invocationId: nativeCall.id,
        toolRef: binding.descriptor.toolRef,
        projectionDigest: binding.projectionDigest,
      },
      binding,
    );
    const captured = {
      kind: "captured",
      call: nativeCall,
      operationBinding: contract.binding,
      nativeArgumentsDigest: digest,
      result: completed,
      binding,
      mutationOutcome: "not-dispatched",
    } as const;
    expect(() => {
      f.store.updateChatToolTranscript(
        f.id,
        {
          ...captured,
          call: {
            ...nativeCall,
            arguments: { expectedActorKey: "other" },
          },
        },
        "coding-private-input",
      );
    }).toThrow();
    f.store.updateChatToolTranscript(f.id, captured, "coding-private-input");
    expect(f.store.findMessageById(f.id)?.toolTranscript?.exchanges[0]).toMatchObject({
      humanInput: awaiting,
      result: { status: "denied", effectStarted: false },
      mutationOutcome: "not-dispatched",
    });
  });
  it("refuses forged pending native digests and does not accept them on ordinary Chat IDs", () => {
    const f = fixture();
    const operationBinding = jiraOperationBindingForTool("jira.login");
    if (operationBinding === undefined) throw new TypeError("Missing private login contract");
    const digest = sha256Hex(canonicalise(inputCall.arguments));
    for (const update of [
      { kind: "started", call: inputCall, operationBinding, nativeArgumentsDigest: digest },
      {
        kind: "started",
        call: { ...inputCall, id: "mcp-private-input" },
        operationBinding,
        nativeArgumentsDigest: "f".repeat(64),
      },
    ] as const)
      expect(() => {
        f.store.updateChatToolTranscript(f.id, update, "coding-private-input");
      }).toThrow();
    expect(f.store.findMessageById(f.id)?.toolTranscript).toBeUndefined();
  });
});

describe("draft batch progress on the stored exchange", () => {
  const batchCall = { id: "batch-call", name: "jira_draft_batch", arguments: {} };
  const progress = {
    phase: "drafting",
    draftedCount: 4,
    plannedCount: 10,
    coveredRequirementCount: 8,
    requirementCount: 30,
    failedCount: 1,
  } as const;
  const batchExchange = (store: UiStore, id: string): ChatToolExchange | undefined =>
    store
      .findMessageById(id)
      ?.toolTranscript?.exchanges.find((entry) => entry.call.id === "batch-call");

  it("persists each page on the running call, keeps it when the call settles and logs counts only", () => {
    const { store, id, logs } = fixture();
    store.updateChatToolTranscript(id, { kind: "started", call: batchCall }, "batch-progress");
    store.updateChatToolTranscript(
      id,
      { kind: "progress", callId: batchCall.id, batchProgress: progress },
      "batch-progress",
    );
    expect(batchExchange(store, id)?.batchProgress).toEqual(progress);
    const later = { ...progress, draftedCount: 6 };
    store.updateChatToolTranscript(
      id,
      { kind: "progress", callId: batchCall.id, batchProgress: later },
      "batch-progress",
    );
    store.updateChatToolTranscript(
      id,
      { kind: "settled", callId: batchCall.id, result: result() },
      "batch-progress",
    );
    expect(batchExchange(store, id)).toMatchObject({
      batchProgress: later,
      result: { status: "denied" },
    });
    const lines = logs.events.filter(
      (entry) => entry.op === "chat.tool-transcript.updated" && entry.extra?.phase === "progress",
    );
    expect(lines).toHaveLength(2);
    expect(lines[1]?.extra).toMatchObject({
      batchPhase: "drafting",
      batchDraftedCount: 6,
      batchPlannedCount: 10,
      batchFailedCount: 1,
    });
    expectActivityLogProof(
      "chat.tool-transcript.updated.line",
      formatActivityLogProofLine(lines[1] ?? {}),
    );
  });

  it("refuses progress for another tool, an unknown or settled call and invalid counts", () => {
    const { store, id } = fixture();
    store.updateChatToolTranscript(id, { kind: "started", call }, "batch-progress");
    store.updateChatToolTranscript(id, { kind: "started", call: batchCall }, "batch-progress");
    const progressFor = (callId: string, batchProgress: unknown): void => {
      store.updateChatToolTranscript(
        id,
        { kind: "progress", callId, batchProgress: batchProgress as typeof progress },
        "batch-progress",
      );
    };
    expect(() => {
      progressFor(call.id, progress);
    }).toThrow("identity conflict");
    expect(() => {
      progressFor("missing", progress);
    }).toThrow("identity conflict");
    for (const invalid of [
      { ...progress, phase: "finished" },
      { ...progress, draftedCount: 11 },
      { ...progress, extra: "text" },
    ]) {
      expect(() => {
        progressFor(batchCall.id, invalid);
      }).toThrow("Invalid tool progress");
    }
    store.updateChatToolTranscript(
      id,
      { kind: "settled", callId: batchCall.id, result: result() },
      "batch-progress",
    );
    expect(() => {
      progressFor(batchCall.id, progress);
    }).toThrow("identity conflict");
    expect(batchExchange(store, id)?.batchProgress).toBeUndefined();
  });

  it("rejects a stored transcript that carries progress on any other tool", () => {
    const { store, db, id } = fixture();
    store.updateChatToolTranscript(id, { kind: "started", call: batchCall }, "batch-progress");
    store.updateChatToolTranscript(
      id,
      { kind: "progress", callId: batchCall.id, batchProgress: progress },
      "batch-progress",
    );
    const row = db.prepare("SELECT tool_transcript_json FROM chat_messages WHERE id = ?").get(id);
    const tampered = String(row?.tool_transcript_json).replace("jira_draft_batch", "jira_issue");
    db.prepare("UPDATE chat_messages SET tool_transcript_json = ? WHERE id = ?").run(tampered, id);
    expect(() => store.findMessageById(id)).toThrow("invalid");
  });
});
