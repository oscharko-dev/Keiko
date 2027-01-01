import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { defaultServerDiagnosticSink, type ServerDiagnosticRecord } from "../diagnostics-log.js";
import type { ServerLogEvent } from "../observability/index.js";
import { processServerLogSink } from "../process-log-sink.js";
import { ERASED_OWNER, eraseChats, scrubChatText } from "./chatErasure.js";
import { CHAT_HISTORY_SEARCH_INDEXES } from "./chatHistorySearchSchema.js";
import { createChatMemoryLearningStore } from "./chatMemoryLearning.js";
import { buildUiStoreOverDatabase, openNodeUiDatabase } from "./db.js";
import type { UiStore } from "./types.js";

// Terms no other text shares a part with, so a prefix-compressed index page holds their tail.
const SECRET_TAIL = "canaryword";
const SECRET_LETTER = "ꔂ";
const SECRET = `ꔀꔁ${SECRET_LETTER}ꔃ qz${SECRET_TAIL}`;
const SCRUB_OP = "store.chat-text.scrubbed";

interface Fixture {
  readonly db: DatabaseSync;
  readonly store: UiStore;
  readonly project: string;
}

let root: string;
let dbPath: string;
let events: ServerLogEvent[];
let diagnostics: ServerDiagnosticRecord[];
const open: DatabaseSync[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  root = mkdtempSync(join(realpathSync(tmpdir()), "keiko-chat-erasure-"));
  dbPath = join(root, "keiko-ui.db");
  events = [];
  diagnostics = [];
  vi.spyOn(processServerLogSink(), "write").mockImplementation((event) => {
    events.push(event);
  });
  vi.spyOn(defaultServerDiagnosticSink, "record").mockImplementation((entry) => {
    diagnostics.push(entry);
  });
});

afterEach(() => {
  for (const db of open.splice(0)) if (db.isOpen) db.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function openStore(): Fixture {
  const db = openNodeUiDatabase(dbPath);
  open.push(db);
  const store = buildUiStoreOverDatabase(db);
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  return { db, store, project: store.createProject(project).path };
}

function addChat({ db, store, project }: Fixture, count: number, text: string): string {
  const { id } = store.createChat(project, "Chat", "fixture");
  const insert = db.prepare(
    "INSERT INTO chat_messages (id, chat_id, role, content, timestamp) VALUES (?, ?, ?, ?, ?)",
  );
  for (let index = 0; index < count; index += 1) {
    const role = index % 2 === 0 ? "user" : "assistant";
    insert.run(`${id}-${String(index)}`, id, role, `note ${String(index)} ${text}`, index + 1);
  }
  return id;
}

function count(db: DatabaseSync, sql: string, ...values: string[]): number {
  return Number(db.prepare(`SELECT count(*) AS n FROM ${sql}`).get(...values)?.n);
}

function waitingCount(db: DatabaseSync): number {
  return count(db, "chat_messages WHERE chat_id = ?", ERASED_OWNER);
}

function indexHits(db: DatabaseSync, term: string): number {
  return count(db, "chat_history_words WHERE chat_history_words MATCH ?", term);
}

function residue(...texts: readonly string[]): readonly string[] {
  const files = [dbPath, `${dbPath}-wal`].filter((path) => existsSync(path));
  const bytes = Buffer.concat(files.map((path) => readFileSync(path)));
  const wanted = texts.length > 0 ? texts : [SECRET_LETTER, SECRET_TAIL, "note 3 "];
  return wanted.filter((text) => bytes.includes(text));
}

function checkIndexes(db: DatabaseSync): void {
  for (const name of CHAT_HISTORY_SEARCH_INDEXES)
    db.exec(`INSERT INTO ${name}(${name}, rank) VALUES ('integrity-check', 1)`);
}

function scrubLines(): readonly ServerLogEvent[] {
  return events.filter((event) => event.op === SCRUB_OP);
}

async function runScheduledScrub(delayMs: number): Promise<void> {
  const before = scrubLines().length;
  await vi.advanceTimersByTimeAsync(delayMs);
  await vi.waitUntil(() => scrubLines().length > before, { interval: 1 });
}

describe("deleting a chat", () => {
  it("does a bounded amount of index work per message while the caller waits", () => {
    const fixture = openStore();
    const chatId = addChat(fixture, 60, "the quick brown fox jumps over the lazy dog again");
    addChat(fixture, 60, "the quick brown fox jumps over the lazy dog again");
    const changes = (): number =>
      Number(fixture.db.prepare("SELECT total_changes() AS n").get()?.n);
    const before = changes();
    fixture.store.deleteChat(chatId);
    // A few row updates per message. Cutting the terms out of the indexes one by one took more than
    // seventy index writes for each of these short messages.
    expect(changes() - before).toBeLessThan(4 * 60);
  });

  it("is complete for every reader before any background work ran", () => {
    const fixture = openStore();
    const { db, store } = fixture;
    const chatId = addChat(fixture, 30, SECRET);
    const kept = addChat(fixture, 4, "stays");
    db.prepare("UPDATE chat_messages SET memory_learning = 'desktop' WHERE role = 'user'").run();
    store.deleteChat(chatId);

    expect(waitingCount(db)).toBe(30);
    expect(store.findChatById(chatId)).toBeUndefined();
    expect(store.listMessages(chatId)).toEqual([]);
    expect(store.findMessageById(`${chatId}-0`)).toBeUndefined();
    expect(store.messageWordCounts().documentCount).toBe(2);
    expect(store.messageWordCounts().documentsStating(`qz${SECRET_TAIL}`)).toBe(0);
    expect(createChatMemoryLearningStore(db).listChatsWithPending(10)).toEqual([kept]);
    expect(store.countMessages(kept)).toBe(4);
    expect(
      createChatMemoryLearningStore(db).markMessage(`${chatId}-0`, { surface: "desktop" }),
    ).toBe(false);
    expect(store.findChatById(ERASED_OWNER)).toBeUndefined();
    expect(store.listProjects().map((project) => project.path)).toEqual([fixture.project]);
    expect(store.listChatHistory(undefined, 10).chats.map((chat) => chat.id)).toEqual([kept]);
  });

  it("removes the text from the database, the indexes and the write-ahead log", async () => {
    const fixture = openStore();
    const { db, store } = fixture;
    const chatId = addChat(fixture, 60, SECRET);
    const kept = addChat(fixture, 60, "stays");
    expect(residue()).toEqual([SECRET_LETTER, SECRET_TAIL, "note 3 "]);
    db.prepare("DELETE FROM chat_messages WHERE id = ?").run(`${kept}-3`);
    store.deleteChat(chatId, "request-1");
    await runScheduledScrub(250);

    expect(residue()).toEqual([]);
    expect(waitingCount(db)).toBe(0);
    expect(count(db, "store_pending_scrubs")).toBe(0);
    expect(indexHits(db, "stays")).toBe(59);
    checkIndexes(db);
    const [line] = scrubLines();
    if (line === undefined) throw new Error("expected a scrub line");
    expect(line.parentCorrelationId).toBe("request-1");
    expect(
      expectActivityLogProof("store.chat-text.scrubbed.outcome", formatActivityLogProofLine(line)),
    ).toMatchObject({ outcome: "complete", erasureCount: 1, messageCount: 60, attempt: 1 });
  });

  it("takes the messages' rows in other tables along and leaves those of other chats", () => {
    const fixture = openStore();
    const { db, store } = fixture;
    const chatId = addChat(fixture, 2, SECRET);
    const kept = addChat(fixture, 2, "stays");
    const cut = db.prepare(
      "INSERT INTO chat_answer_cuts (message_id, answer, reason) VALUES (?, 'answer', 'length')",
    );
    cut.run(`${chatId}-0`);
    cut.run(`${kept}-0`);
    store.deleteChat(chatId);
    expect(db.prepare("SELECT message_id FROM chat_answer_cuts").all()).toEqual([
      { message_id: `${kept}-0` },
    ]);
    expect(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);
  });

  it("knows what every reference to a message does when the message goes", () => {
    const { db } = openStore();
    const references = db
      .prepare(
        `SELECT DISTINCT link."to" AS target, link.on_delete AS action
           FROM sqlite_master AS tables JOIN pragma_foreign_key_list(tables.name) AS link
          WHERE link."table" = 'chat_messages' ORDER BY action`,
      )
      .all();
    const nested = db
      .prepare(
        `SELECT child.name AS name FROM sqlite_master AS child
           JOIN pragma_foreign_key_list(child.name) AS link
          WHERE link."table" IN (SELECT parent.name FROM sqlite_master AS parent
            JOIN pragma_foreign_key_list(parent.name) AS up
            WHERE up."table" = 'chat_messages' AND up.on_delete = 'CASCADE')`,
      )
      .all();
    // A row that goes with a message may take no further rows along: the background deletes it
    // while foreign keys rest.
    expect(nested).toEqual([]);
    // Another action needs a decision in `removeMessageReferences`, another target its own search.
    expect(references).toEqual([
      { target: "id", action: "CASCADE" },
      { target: "id", action: "SET NULL" },
    ]);
  });

  // The room held for an answer hangs on its chunk, which the background removes with the message.
  it("leaves no reserved answer room behind a deleted chat", async () => {
    const fixture = openStore();
    const { db, store } = fixture;
    const chatId = addChat(fixture, 3, SECRET);
    store.deleteChat(chatId);
    // A write that arrives late meets the background removal, where foreign keys rest.
    db.prepare("INSERT INTO chat_answer_chunks VALUES (?, 0, 'streamed')").run(`${chatId}-0`);
    expect(count(db, "chat_answer_reserve")).toBe(1);
    await runScheduledScrub(250);
    expect(count(db, "chat_answer_chunks")).toBe(0);
    expect(count(db, "chat_answer_reserve")).toBe(0);
  });

  it("answers for an unknown chat as before and owes nothing", () => {
    const { db, store } = openStore();
    expect(() => {
      store.deleteChat("missing");
    }).toThrow("Chat not found");
    expect(count(db, "store_pending_scrubs")).toBe(0);
  });

  it("deletes one message larger than a whole step", async () => {
    const fixture = openStore();
    const chatId = addChat(fixture, 3, `${SECRET} ${"long text ".repeat(8_000)}`);
    fixture.store.deleteChat(chatId);
    await runScheduledScrub(250);
    expect(residue()).toEqual([]);
    expect(scrubLines()[0]?.extra).toMatchObject({ messageCount: 3 });
  });

  it("joins a caller's transaction and is undone with it", async () => {
    const fixture = openStore();
    const { db, store } = fixture;
    const chatId = addChat(fixture, 3, SECRET);
    db.exec("BEGIN IMMEDIATE");
    store.deleteChat(chatId);
    db.exec("ROLLBACK");
    expect(store.listMessages(chatId)).toHaveLength(3);
    db.exec("BEGIN IMMEDIATE");
    store.deleteChat(chatId);
    db.exec("COMMIT");
    expect(await scrubChatText(db)).toBe("complete");
    expect(residue()).toEqual([]);
  });

  it("keeps apart turn ids that two erased chats share", () => {
    const fixture = openStore();
    const { db, store } = fixture;
    const chats = [addChat(fixture, 1, "a"), addChat(fixture, 1, "b")];
    db.exec("UPDATE chat_messages SET client_turn_id = 'same', client_turn_state = 'completed'");
    for (const chatId of chats) store.deleteChat(chatId);
    expect(waitingCount(db)).toBe(2);
  });
});

describe("removing a project", () => {
  it("erases all of its chats the same way", async () => {
    const fixture = openStore();
    addChat(fixture, 30, SECRET);
    addChat(fixture, 30, SECRET);
    fixture.store.deleteProject(fixture.project, undefined, undefined, "request-2");
    expect(waitingCount(fixture.db)).toBe(60);
    expect(fixture.store.listProjects()).toEqual([]);
    await runScheduledScrub(250);
    expect(scrubLines()[0]?.parentCorrelationId).toBe("request-2");
    expect(count(fixture.db, "projects")).toBe(0);
    expect(count(fixture.db, "chats")).toBe(0);
    expect(residue()).toEqual([]);
    expect(count(fixture.db, "chat_messages")).toBe(0);
  });
});

describe("a removal that does not commit", () => {
  it("leaves the chat whole when the write fails", () => {
    const fixture = openStore();
    const { db, store } = fixture;
    const chatId = addChat(fixture, 3, "stays");
    expect(() =>
      eraseChats(db, [chatId], () => {
        db.prepare("DELETE FROM chats WHERE id = ?").run(chatId);
        throw new Error("injected");
      }),
    ).toThrow("injected");
    expect(store.listMessages(chatId).map((message) => message.id)).toEqual([
      `${chatId}-0`,
      `${chatId}-1`,
      `${chatId}-2`,
    ]);
    expect(count(db, "store_pending_scrubs")).toBe(0);
    // The indexes still cut a removed term out in place.
    db.prepare("DELETE FROM chat_messages WHERE id = ?").run(`${chatId}-0`);
    checkIndexes(db);
  });

  it("leaves the chat whole when the process ends before the commit", () => {
    const fixture = openStore();
    const chatId = addChat(fixture, 3, "stays");
    fixture.db.exec("BEGIN IMMEDIATE");
    fixture.store.deleteChat(chatId);
    fixture.db.close();
    expect(openStore().store.countMessages(chatId)).toBe(3);
  });

  it("records what it owes in a store without the table for it", () => {
    const fixture = openStore();
    const chatId = addChat(fixture, 3, SECRET);
    fixture.db.exec("DROP TABLE store_pending_scrubs");
    fixture.store.deleteChat(chatId);
    expect(count(fixture.db, "store_pending_scrubs")).toBe(1);
  });
});

describe("the background scrub", () => {
  it("is finished by the next open when the process ended before it", async () => {
    const fixture = openStore();
    const chatId = addChat(fixture, 30, SECRET);
    fixture.store.deleteChat(chatId);
    fixture.db.close();
    await vi.advanceTimersByTimeAsync(250);
    expect(scrubLines()).toEqual([]);

    const reopened = openStore();
    expect(reopened.store.findChatById(chatId)).toBeUndefined();
    await runScheduledScrub(250);
    expect(residue()).toEqual([]);
    expect(scrubLines()[0]?.extra).toMatchObject({ outcome: "complete", messageCount: 30 });
  });

  it("drops the notes of removed terms from an index that shrank, grew and shrank again", async () => {
    // FTS5 keeps such notes, with the terms, while the deepest level of an index is empty. These
    // sizes produce that state: without the second merge both indexes still hold the terms.
    const fixture = openStore();
    const { db, store } = fixture;
    let written = 0;
    const chat = (messages: number, text: (index: number) => string): string => {
      const { id } = store.createChat(fixture.project, "Chat", "fixture");
      const insert = db.prepare(
        "INSERT INTO chat_messages (id, chat_id, role, content, timestamp) VALUES (?, ?, 'user', ?, ?)",
      );
      for (let index = 0; index < messages; index += 1)
        insert.run(`${id}-${String(index)}`, id, text(index), (written += 1));
      return id;
    };
    const chatter = (seed: number): string =>
      Array.from(
        { length: 40 },
        (_, word) => `w${String((seed * 1009 + word * word * 31 + word * 7) % 3989)}x`,
      ).join(" ");
    chat(17, chatter);
    store.deleteChat(chat(1, () => "hello there"));
    await scrubChatText(db);
    chat(25, (index) => chatter(index + 100));
    store.deleteChat(chat(6, (index) => `${chatter(index + 900)} ${SECRET}`));
    await scrubChatText(db);
    expect(residue(SECRET_LETTER, SECRET_TAIL)).toEqual([]);
    checkIndexes(db);
  });

  it("deletes no row while the text of an erased message is still in one", async () => {
    // A deletion moves neighbouring rows to other pages and leaves unreachable copies of them.
    const fixture = openStore();
    const { db, store } = fixture;
    const chats = [1, 2, 3].map(() => addChat(fixture, 40, SECRET));
    store.deleteChat(chats[0] ?? "");
    const textLeft: number[] = [];
    // Enforcing them makes SQLite search every referencing table once per message.
    const enforced: unknown[] = [];
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      if (sql.startsWith("DELETE FROM chat_messages")) {
        textLeft.push(
          Number(
            prepare(
              `SELECT count(*) AS n FROM chat_messages JOIN chats ON chats.id = chat_id
                WHERE project_path = ? AND instr(content, ?) > 0`,
            ).get(ERASED_OWNER, SECRET)?.n,
          ),
        );
        enforced.push(prepare("PRAGMA foreign_keys").get()?.foreign_keys);
        const next = chats[textLeft.length];
        if (next !== undefined) {
          // Lands between two deletions, whose text then has to be overwritten first.
          setImmediate(() => {
            store.deleteChat(next);
          });
        }
      }
      return prepare(sql);
    });
    expect(await scrubChatText(db)).toBe("complete");
    expect(new Set(enforced)).toEqual(new Set([0]));
    expect(textLeft.length).toBeGreaterThan(4);
    expect(new Set(textLeft)).toEqual(new Set([0]));
    expect(residue()).toEqual([]);
  });

  it("overwrites every column that can hold a person's words", async () => {
    const fixture = openStore();
    const { db, store } = fixture;
    const chatId = addChat(fixture, 2, SECRET);
    const columns = db
      .prepare("SELECT name FROM pragma_table_info('chat_messages') WHERE type = 'TEXT'")
      .all()
      .map((column) => String(column.name))
      .filter((name) => !["id", "chat_id", "role"].includes(name))
      .filter((name) => !name.startsWith("memory_learning"));
    const row = `${chatId}-0`;
    for (const name of columns)
      db.prepare(`UPDATE chat_messages SET ${name} = ? WHERE id = ?`).run(
        JSON.stringify([{ text: `${SECRET} ${name}` }]),
        row,
      );
    const sizes = (): unknown =>
      db
        .prepare(
          `SELECT ${columns.map((name) => `octet_length(${name}) AS ${name}`).join(", ")}
           FROM chat_messages WHERE id = ?`,
        )
        .get(row);
    store.deleteChat(chatId);
    const before = sizes();
    const running = scrubChatText(db);
    // The first step has run: the row still exists, with the same size and none of the text.
    expect(sizes()).toEqual(before);
    expect(
      Object.values(db.prepare("SELECT * FROM chat_messages WHERE id = ?").get(row) ?? {})
        .join(" ")
        .includes(SECRET_TAIL),
    ).toBe(false);
    await running;
    expect(residue()).toEqual([]);
  });

  it("bounds a step by the bytes of every column, not only of the message", async () => {
    const fixture = openStore();
    const { db, store } = fixture;
    const chatId = addChat(fixture, 6, SECRET);
    db.prepare("UPDATE chat_messages SET tool_transcript_json = ? WHERE chat_id = ?").run(
      JSON.stringify("x".repeat(100_000)),
      chatId,
    );
    store.deleteChat(chatId);
    const running = scrubChatText(db);
    expect(waitingCount(db)).toBe(4);
    await running;
  });

  it("rewrites the indexes before one round holds too much text", async () => {
    const fixture = openStore();
    const { db, store } = fixture;
    // Five megabytes in 25 messages: a merge step that only passes over removed terms has no other
    // bound than the text one round removed.
    const chatId = addChat(fixture, 25, "long text ".repeat(20_000));
    store.deleteChat(chatId);
    const exec = db.exec.bind(db);
    const waitingAtMerge: number[] = [];
    vi.spyOn(db, "exec").mockImplementation((sql: string) => {
      if (sql.includes("'merge'")) waitingAtMerge.push(waitingCount(db));
      exec(sql);
    });
    await scrubChatText(db);
    expect(waitingAtMerge[0]).toBe(4);
    expect(waitingAtMerge.at(-1)).toBe(0);
  });

  it("removes a reference that a late write added and enforces foreign keys again", async () => {
    const fixture = openStore();
    const { db, store } = fixture;
    const chatId = addChat(fixture, 2, SECRET);
    store.deleteChat(chatId);
    db.prepare(
      "INSERT INTO chat_answer_cuts (message_id, answer, reason) VALUES (?, 'answer', 'length')",
    ).run(`${chatId}-1`);
    await scrubChatText(db);
    expect(count(db, "chat_answer_cuts")).toBe(0);
    expect(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("does not forget an erasure that another process owes in the meantime", async () => {
    const fixture = openStore();
    const { db, store } = fixture;
    const second = addChat(fixture, 3, SECRET);
    store.deleteChat(addChat(fixture, 3, SECRET));
    const prepare = db.prepare.bind(db);
    const other = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("wal_checkpoint")) {
        // The other process finishes this scrub, forgets it and erases the next chat.
        other.mockRestore();
        db.exec("DELETE FROM store_pending_scrubs");
        store.deleteChat(second);
      }
      return prepare(sql);
    });
    expect(await scrubChatText(db)).toBe("complete");
    expect(count(db, "chat_messages")).toBe(0);
    expect(residue()).toEqual([]);
  });

  it("starts over for an erasure that arrives while it runs", async () => {
    const fixture = openStore();
    const first = addChat(fixture, 60, SECRET);
    const second = addChat(fixture, 60, SECRET);
    fixture.store.deleteChat(first);
    const running = scrubChatText(fixture.db);
    fixture.store.deleteChat(second);
    expect(await running).toBe("complete");
    expect(count(fixture.db, "store_pending_scrubs")).toBe(0);
    expect(residue()).toEqual([]);
  });

  it("lets other chats write in between and keeps their text searchable", async () => {
    const fixture = openStore();
    const { db, store } = fixture;
    const kept = addChat(fixture, 3, "stays");
    store.deleteChat(addChat(fixture, 200, SECRET));
    const insert = db.prepare(
      "INSERT INTO chat_messages (id, chat_id, role, content, timestamp) VALUES (?, ?, 'user', 'stays', 99)",
    );
    const state = { settled: false };
    const running = scrubChatText(db).finally(() => {
      state.settled = true;
    });
    let written = 0;
    while (!state.settled) {
      insert.run(`late-${String(written)}`, kept);
      written += 1;
      await new Promise((resolve) => setImmediate(resolve));
    }
    await running;
    expect(written).toBeGreaterThan(8);
    expect(residue()).toEqual([]);
    expect(indexHits(db, "stays")).toBe(3 + written);
    checkIndexes(db);
  });

  it("does not wait for a reader that holds the log, and tries again", async () => {
    const fixture = openStore();
    const reader = new DatabaseSync(dbPath);
    open.push(reader);
    const chatId = addChat(fixture, 3, SECRET);
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM chat_messages").get();
    fixture.store.deleteChat(chatId);
    await runScheduledScrub(250);
    expect(scrubLines()[0]?.extra).toMatchObject({ outcome: "busy", completeness: "partial" });
    expect(fixture.db.prepare("PRAGMA busy_timeout").get()?.timeout).toBe(5_000);
    expect(count(fixture.db, "store_pending_scrubs")).toBe(1);

    reader.exec("COMMIT");
    await runScheduledScrub(1_000);
    expect(scrubLines()[1]?.extra).toMatchObject({ outcome: "complete", attempt: 2 });
    expect(residue()).toEqual([]);
  });

  it("reports a failure with its cause and stops after the last retry", async () => {
    const fixture = openStore();
    fixture.store.deleteChat(addChat(fixture, 3, SECRET));
    const exec = fixture.db.exec.bind(fixture.db);
    vi.spyOn(fixture.db, "exec").mockImplementation((sql: string) => {
      if (sql.includes("'merge'")) throw new Error("injected merge failure");
      exec(sql);
    });
    for (const delay of [250, 1_000, 5_000, 30_000]) await runScheduledScrub(delay);
    expect(vi.getTimerCount()).toBe(0);
    expect(scrubLines().map((line) => line.extra?.outcome)).toEqual(Array(4).fill("failed"));
    expect(diagnostics.map((entry) => entry.correlationId)).toEqual(
      scrubLines().map((line) => line.correlationId),
    );
    expect(scrubLines().map((line) => line.extra?.messageCount)).toEqual([0, 0, 0, 0]);
    expect(count(fixture.db, "store_pending_scrubs")).toBe(1);
  });

  it("gives an erasure that arrives during a failing scrub its own tries", async () => {
    const fixture = openStore();
    const later = addChat(fixture, 1, SECRET);
    fixture.store.deleteChat(addChat(fixture, 3, SECRET));
    const exec = fixture.db.exec.bind(fixture.db);
    const failing = vi.spyOn(fixture.db, "exec").mockImplementation((sql: string) => {
      if (sql.includes("'merge'")) {
        failing.mockRestore();
        fixture.store.deleteChat(later);
        throw new Error("injected merge failure");
      }
      exec(sql);
    });
    await runScheduledScrub(250);
    await runScheduledScrub(250);
    expect(scrubLines().map((line) => line.extra?.outcome)).toEqual(["failed", "complete"]);
    expect(residue()).toEqual([]);
  });
});
