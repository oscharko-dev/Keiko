import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import type { ServerLogEvent } from "../observability/index.js";
import { processServerLogSink } from "../process-log-sink.js";
import { buildUiStoreOverDatabase, openNodeUiDatabase } from "./db.js";
import type { NewChatMessage, UiStore } from "./types.js";

const CORRELATION = "settlement-request-1";
const TURN = "settlement-turn-1";

describe("a turn whose end storage refused", () => {
  let dir: string;
  let db: DatabaseSync;
  let store: UiStore;
  let chatId: string;
  let events: ServerLogEvent[];

  // SQLite itself refuses every write and keeps answering reads, as on a full disk.
  const refuseWrites = (refuse: boolean): void => {
    db.exec(`PRAGMA query_only = ${refuse ? "ON" : "OFF"}`);
  };
  const question = (content = "Question"): NewChatMessage => ({
    chatId,
    role: "user",
    content,
    timestamp: 1,
    runId: undefined,
    workflowId: undefined,
    workflowStatus: undefined,
    shortResult: undefined,
    taskType: undefined,
  });
  const admit = (clientTurnId = TURN, content = "Question"): string => {
    const admission = store.admitChatTurn(clientTurnId, question(content), {
      identityContent: content,
      correlationId: CORRELATION,
    });
    if (admission.kind !== "admitted") throw new Error(`Turn was ${admission.kind}`);
    return admission.userMessage.id;
  };
  const retain = (userMessageId: string): unknown =>
    store.retainInterruptedChatAnswer({
      chatId,
      clientTurnId: TURN,
      userMessageId,
      state: "failed",
      content: "Visible text",
    });
  const page = (): readonly (readonly [string, string | undefined])[] =>
    (store.listMessagePage(chatId, 20)?.messages ?? []).map((row) => [row.content, row.turnState]);
  const recoveries = (): ServerLogEvent[] =>
    events.filter((event) => event.op === "chat.turn.settlement-recovered");

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "keiko-turn-settlement-"));
    db = openNodeUiDatabase(join(dir, "ui.db"));
    store = buildUiStoreOverDatabase(db);
    store.createProject(dir);
    chatId = store.createChat(dir, "Settlement", "example-chat-model").id;
    events = [];
    vi.spyOn(processServerLogSink(), "write").mockImplementation((event) => {
      events.push(event);
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(["failed", "cancelled"] as const)("is %s on the next read", (state) => {
    admit();
    refuseWrites(true);
    expect(() => {
      store.failChatTurn(chatId, TURN, state);
    }).toThrow();
    expect(page()).toEqual([["Question", "pending"]]);
    refuseWrites(false);
    expect(page()).toEqual([["Question", state]]);
    const line = formatActivityLogProofLine(recoveries()[0] ?? {});
    expect(expectActivityLogProof("chat.turn.settlement-recovered.line", line)).toMatchObject({
      correlationId: CORRELATION,
      state,
      refusalCount: 2,
      answerKept: false,
    });
    expect(line).not.toContain("Question");
    page();
    expect(recoveries()).toHaveLength(1);
  });

  it("reports a refusal that stays once per doubling, without a line per read", () => {
    admit();
    refuseWrites(true);
    expect(() => {
      store.failChatTurn(chatId, TURN);
    }).toThrow();
    for (let read = 0; read < 8; read += 1) page();
    const lines = events
      .filter((event) => event.op === "chat.turn.settlement-refused")
      .map((event) =>
        expectActivityLogProof(
          "chat.turn.settlement-refused.line",
          formatActivityLogProofLine(event),
        ),
      );
    expect(lines.map((line) => line.refusalCount)).toEqual([1, 2, 4, 8]);
    expect(lines[0]).toMatchObject({
      correlationId: CORRELATION,
      errorKind: "write-failed",
      state: "failed",
      answerKept: false,
      failureKind: expect.any(String) as unknown,
      frames: expect.any(Array) as unknown,
    });
  });

  it("keeps the text the person saw, also after the plain ending was refused too", () => {
    const userMessageId = admit();
    refuseWrites(true);
    expect(() => retain(userMessageId)).toThrow();
    expect(() => {
      store.failChatTurn(chatId, TURN);
    }).toThrow();
    refuseWrites(false);
    expect(store.listMessages(chatId).map((row) => row.content)).toEqual([
      "Question",
      "Visible text",
    ]);
    expect(recoveries()[0]?.extra).toMatchObject({ refusalCount: 1, answerKept: true });
  });

  it("stores nothing twice when the plain ending went through", () => {
    const userMessageId = admit();
    refuseWrites(true);
    expect(() => retain(userMessageId)).toThrow();
    refuseWrites(false);
    store.failChatTurn(chatId, TURN);
    expect(page()).toEqual([["Question", "failed"]]);
    expect(recoveries()).toEqual([]);
  });

  it("can be sent again at once, and names the refusal while it lasts", () => {
    const userMessageId = admit();
    refuseWrites(true);
    expect(() => {
      store.failChatTurn(chatId, TURN);
    }).toThrow();
    expect(() => admit()).toThrow(/readonly/u);
    refuseWrites(false);
    expect(admit()).toBe(userMessageId);
    // The second attempt is running: a read must not end it.
    expect(page()).toEqual([["Question", "pending"]]);
  });

  it("is ended before the next question of the chat is stored", () => {
    admit();
    refuseWrites(true);
    expect(() => {
      store.failChatTurn(chatId, TURN);
    }).toThrow();
    refuseWrites(false);
    admit("settlement-turn-2", "Next");
    expect(page()).toEqual([
      ["Question", "failed"],
      ["Next", "pending"],
    ]);
  });

  it("answers an inspection with its real end", () => {
    admit();
    refuseWrites(true);
    expect(() => {
      store.failChatTurn(chatId, TURN);
    }).toThrow();
    expect(() => store.inspectChatTurn(chatId, TURN, "Question")).toThrow(/readonly/u);
    refuseWrites(false);
    expect(store.inspectChatTurn(chatId, TURN, "Question").kind).toBe("retryable");
  });

  it("leaves other chats and a deleted chat alone", () => {
    admit();
    const other = store.createChat(dir, "Other", "example-chat-model").id;
    refuseWrites(true);
    expect(() => {
      store.failChatTurn(chatId, TURN);
    }).toThrow();
    refuseWrites(false);
    store.listMessagePage(other, 20);
    expect(recoveries()).toEqual([]);
    store.deleteChat(chatId);
    store.listMessages(chatId);
    expect(recoveries()).toEqual([]);
  });

  it("is not repeated inside another operation's transaction", () => {
    admit();
    refuseWrites(true);
    expect(() => {
      store.failChatTurn(chatId, TURN);
    }).toThrow();
    refuseWrites(false);
    db.exec("BEGIN IMMEDIATE");
    expect(page()).toEqual([["Question", "pending"]]);
    db.exec("ROLLBACK");
    expect(page()).toEqual([["Question", "failed"]]);
  });

  it("is not kept for a request the store turned down", () => {
    expect(() => {
      store.failChatTurn(chatId, "");
    }).toThrow();
    store.listMessages(chatId);
    expect(recoveries()).toEqual([]);
  });
});
