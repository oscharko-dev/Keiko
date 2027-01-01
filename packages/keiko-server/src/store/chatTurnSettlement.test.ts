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
  const retain = (userMessageId: string, content = "Visible text"): unknown =>
    store.retainInterruptedChatAnswer({
      chatId,
      clientTurnId: TURN,
      userMessageId,
      state: "failed",
      content,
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

  it("deletes the checkpoint with the owning question", () => {
    const id = admit();
    store.checkpointChatAnswer(id, 0, "One");
    expect(db.prepare("SELECT content FROM chat_answer_chunks").get()).toEqual({ content: "One" });
    expect(db.prepare("SELECT count(*) AS n FROM chat_answer_reserve").get()).toEqual({ n: 1 });
    db.prepare("DELETE FROM chat_messages WHERE id = ?").run(id);
    expect(db.prepare("SELECT count(*) AS n FROM chat_answer_chunks").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT count(*) AS n FROM chat_answer_reserve").get()).toEqual({ n: 0 });
  });

  it.each(["failed", "cancelled"] as const)("clears the checkpoint when a turn is %s", (state) => {
    const id = admit();
    store.checkpointChatAnswer(id, 0, "One");
    store.checkpointChatAnswer(id, 1, "Two");
    expect(page()).toEqual([["Question", "pending"]]);
    store.failChatTurn(chatId, TURN, state);
    store.checkpointChatAnswer(id, 2, "late");
    expect(db.prepare("SELECT count(*) AS n FROM chat_answer_chunks").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT count(*) AS n FROM chat_answer_reserve").get()).toEqual({ n: 0 });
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
      answerWaiting: false,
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
    expect(recoveries()[0]?.extra).toMatchObject({ refusalCount: 2, answerKept: true });
  });

  it("says that the text is lost when only the plain ending went through", () => {
    const userMessageId = admit();
    refuseWrites(true);
    expect(() => retain(userMessageId)).toThrow();
    refuseWrites(false);
    store.failChatTurn(chatId, TURN);
    expect(page()).toEqual([["Question", "failed"]]);
    expect(recoveries().map((event) => event.extra)).toEqual([
      expect.objectContaining({ refusalCount: 1, answerKept: false }),
    ]);
  });

  it("settles while returning a large displaced question to the empty composer", () => {
    const text = "Q".repeat(96 * 1024);
    store.updateChatDraft(chatId, { text, expectedRevision: 0 });
    const admission = store.admitChatTurn(TURN, question(text), {
      identityContent: text,
      draftSubmission: { revision: 1 },
    });
    if (admission.kind !== "admitted") throw new Error("Missing admission");
    store.updateChatDraft(chatId, { text: "", expectedRevision: 1 });
    const id = admission.userMessage.id;
    store.checkpointChatAnswer(id, 0, "One");
    // Reclaim the free pages left by clearing the composer before the disk fills.
    db.exec("VACUUM");
    db.exec("PRAGMA max_page_count = 1");
    expect(() => retain(id, "One" + "x".repeat(950_000))).toThrow(/full/u);
    store.failChatTurn(chatId, TURN);
    expect(page()).toEqual([
      [text, "failed"],
      ["One", "failed"],
    ]);
    expect(store.readChatDraft(chatId).text).toBe(text);
  });

  it("recovers a published prefix once across restarts", () => {
    const id = admit();
    store.checkpointChatAnswer(id, 0, "One");
    store.checkpointChatAnswer(id, 1, "Two");
    for (let restart = 0; restart < 2; restart += 1) {
      store.close();
      db = openNodeUiDatabase(join(dir, "ui.db"));
      store = buildUiStoreOverDatabase(db);
      expect(page()).toEqual([
        ["Question", "failed"],
        ["OneTwo", "failed"],
      ]);
    }
    db.prepare("DELETE FROM chat_messages WHERE id = ?").run(id);
    expect(db.prepare("SELECT count(*) AS n FROM chat_answer_chunks").get()).toEqual({ n: 0 });
  });

  it.each([
    { via: "handler", size: 18, count: 1 },
    { via: "read", size: 18, count: 1 },
    { via: "handler", size: 3750, count: 1 },
    { via: "handler", size: 3750, count: 10 },
    { via: "handler", size: 16, count: 4400 },
    { via: "read", size: 3750, count: 10 },
  ])(
    "settles with the checkpointed prefix when the remaining answer cannot fit ($via, $count × $size)",
    ({ via, size, count }) => {
      const id = admit();
      const chunks = Array.from({ length: count }, (_, i) =>
        String.fromCodePoint(65 + (i % 26)).repeat(size),
      );
      db.exec("BEGIN IMMEDIATE");
      for (const [sequence, chunk] of chunks.entries())
        store.checkpointChatAnswer(id, sequence, chunk);
      db.exec("COMMIT");
      const prefix = chunks.join("");
      db.exec("PRAGMA max_page_count = 1");
      const tail = "Further text ".repeat(20_000);
      expect(() => {
        store.checkpointChatAnswer(id, count, tail);
      }).toThrow(/full/u);
      expect(() => retain(id, prefix + tail)).toThrow(/full/u);
      if (via === "handler") store.failChatTurn(chatId, TURN);
      expect(page()).toEqual([
        ["Question", "failed"],
        [prefix, "failed"],
      ]);
      expect(recoveries()[0]?.extra).toMatchObject({ answerKept: true });
      store.close();
      db = openNodeUiDatabase(join(dir, "ui.db"));
      store = buildUiStoreOverDatabase(db);
      expect(page()).toEqual([
        ["Question", "failed"],
        [prefix, "failed"],
      ]);
      expect(db.prepare("SELECT count(*) AS n FROM chat_answer_reserve").get()).toEqual({ n: 0 });
      expect(store.listGatewayMessages(chatId, "another-turn", 20)).not.toContainEqual(
        expect.objectContaining({ content: prefix }),
      );
    },
  );

  it("ends the question without its text while the disk has no room for the text", () => {
    const userMessageId = admit();
    const text = "Visible text ".repeat(20_000);
    refuseWrites(true);
    expect(() => retain(userMessageId, text)).toThrow();
    expect(() => {
      store.failChatTurn(chatId, TURN);
    }).toThrow();
    refuseWrites(false);
    // SQLite refuses only what needs new pages, as a nearly full disk does.
    db.exec("PRAGMA max_page_count = 1");
    expect(page()).toEqual([["Question", "failed"]]);
    expect(recoveries()[0]?.extra).toMatchObject({ refusalCount: 3, answerKept: false });
    db.exec("PRAGMA max_page_count = 1000000");
    admit("settlement-turn-2", "Next");
    expect(page()).toEqual([
      ["Question", "failed"],
      ["Next", "pending"],
    ]);
  });

  it("keeps the time at which the answer ended", () => {
    let time = 100;
    const timed = buildUiStoreOverDatabase(db, { now: () => time });
    const admission = timed.admitChatTurn(TURN, question());
    if (admission.kind !== "admitted") throw new Error("Missing turn admission");
    refuseWrites(true);
    expect(() =>
      timed.retainInterruptedChatAnswer({
        chatId,
        clientTurnId: TURN,
        userMessageId: admission.userMessage.id,
        state: "failed",
        content: "Visible text",
      }),
    ).toThrow();
    refuseWrites(false);
    time = 900;
    expect(timed.listMessages(chatId).at(-1)).toMatchObject({
      content: "Visible text",
      timestamp: 100,
    });
  });

  it("gives the text back to a draft that is read before the messages", () => {
    const { revision } = store.updateChatDraft(chatId, {
      text: "Question",
      expectedRevision: store.readChatDraft(chatId).revision,
    });
    const admission = store.admitChatTurn(TURN, question(), {
      identityContent: "Question",
      draftSubmission: { revision },
    });
    expect(admission.kind).toBe("admitted");
    refuseWrites(true);
    expect(() => {
      store.failChatTurn(chatId, TURN);
    }).toThrow();
    refuseWrites(false);
    expect(store.readChatDraft(chatId).text).toBe("Question");
  });

  it("does not let a newer question pass it while storage refuses", () => {
    admit();
    refuseWrites(true);
    expect(() => {
      store.failChatTurn(chatId, TURN);
    }).toThrow();
    expect(() => store.inspectChatTurn(chatId, "settlement-turn-2", "Next")).toThrow(/readonly/u);
  });

  it("is dropped once the turn has its answer", () => {
    const userMessageId = admit();
    refuseWrites(true);
    expect(() => {
      store.failChatTurn(chatId, TURN);
    }).toThrow();
    refuseWrites(false);
    const staged = store.createTurnAssistant(userMessageId, {
      ...question("Answer"),
      role: "assistant",
    });
    expect(store.completeChatTurn(chatId, TURN, "Question", staged.id).kind).toBe("completed");
    expect(page().map(([content]) => content)).toEqual(["Question", "Answer"]);
    expect(recoveries()).toEqual([]);
  });

  it("is dropped with its project", () => {
    admit();
    refuseWrites(true);
    expect(() => {
      store.failChatTurn(chatId, TURN);
    }).toThrow();
    refuseWrites(false);
    store.deleteProject(dir);
    store.listMessages(chatId);
    expect(recoveries()).toEqual([]);
  });

  it("does not hold up the chat when its repeat fails for good", () => {
    admit();
    refuseWrites(true);
    expect(() => {
      store.failChatTurn(chatId, TURN);
    }).toThrow();
    page();
    refuseWrites(false);
    db.exec(
      "CREATE TRIGGER broken BEFORE UPDATE ON chat_messages WHEN NEW.client_turn_state = 'failed' BEGIN SELECT RAISE(ABORT, 'broken'); END",
    );
    admit("settlement-turn-2", "Next");
    expect(page()).toEqual([
      ["Question", "pending"],
      ["Next", "pending"],
    ]);
    // The third refusal is no doubling; giving up is reported all the same.
    expect(
      events
        .filter((event) => event.op === "chat.turn.settlement-refused")
        .map((event) => event.extra),
    ).toEqual([
      expect.objectContaining({ refusalCount: 1, abandoned: false }),
      expect.objectContaining({ refusalCount: 2, abandoned: false }),
      expect.objectContaining({ refusalCount: 3, abandoned: true }),
    ]);
  });

  it("is not kept for a failure that is no refusal of storage", () => {
    admit();
    db.exec(
      "CREATE TRIGGER broken BEFORE UPDATE ON chat_messages BEGIN SELECT RAISE(ABORT, 'broken'); END",
    );
    expect(() => {
      store.failChatTurn(chatId, TURN);
    }).toThrow("broken");
    db.exec("DROP TRIGGER broken");
    expect(page()).toEqual([["Question", "pending"]]);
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
