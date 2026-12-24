import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { redactContent } from "@oscharko-dev/keiko-security";
import { checkProperty } from "../../../../tests/support/property-testing.js";
import { defaultServerDiagnosticSink, type ServerDiagnosticRecord } from "../diagnostics-log.js";
import type { ChatTurnImage } from "./chatTurnImages.js";
import { buildUiStoreOverDatabase, runMigrations, type UiStore } from "./index.js";
import { rewindSchemaFixture } from "./legacySchemaTestFixture.js";

const IMAGE: ChatTurnImage = {
  id: "d9428888-122b-4b3e-a23f-123456789abc",
  attachmentRef: `chat-attachment:${"a".repeat(64)}`,
  mimeType: "image/png",
  sizeBytes: 12,
  sha256: "b".repeat(64),
};

let db: DatabaseSync;
let store: UiStore;
let chatId: string;
let projectPath: string;

function message(role: "user" | "assistant"): string {
  return store.createMessage({
    chatId,
    role,
    content: "synthetic",
    timestamp: 1,
    runId: undefined,
    workflowId: undefined,
    workflowStatus: undefined,
    shortResult: undefined,
    taskType: undefined,
  }).id;
}

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  runMigrations(db);
  store = buildUiStoreOverDatabase(db);
  projectPath = realpathSync(mkdtempSync(join(tmpdir(), "keiko-turn-images-")));
  store.createProject(projectPath, "Images");
  chatId = store.createChat(projectPath, "Images", "vision").id;
});

afterEach(() => {
  db.close();
  rmSync(projectPath, { recursive: true, force: true });
});

it("keeps the images with their question and out of the message itself", () => {
  const id = message("user");
  expect(store.readTurnImages(id)).toEqual([]);
  store.recordTurnImages(id, [IMAGE]);
  expect(store.readTurnImages(id)).toEqual([IMAGE]);
  expect(JSON.stringify(store.findMessageById(id))).not.toContain(IMAGE.attachmentRef);
});

it("stores only the known descriptor fields", () => {
  const id = message("user");
  store.recordTurnImages(id, [{ ...IMAGE, note: "private" } as ChatTurnImage]);
  expect(store.readTurnImages(id)).toEqual([IMAGE]);
});

it("shows the question's pictures by name, redacted, on one line and bounded", () => {
  const id = message("user");
  store = buildUiStoreOverDatabase(db, {
    redactContentString: (text) => text.replaceAll("geheim", "[REDACTED]"),
  });
  store.recordTurnImages(id, [
    { ...IMAGE, name: "geheim Umsatz.png" },
    { ...IMAGE, name: "Umsä\ntze.png" },
    { ...IMAGE, name: "x".repeat(300) },
    { ...IMAGE, name: "\u0000 " },
  ]);
  const shown = { id: IMAGE.id, kind: "image", sizeBytes: IMAGE.sizeBytes };
  expect(store.findMessageById(id)?.attachments).toEqual([
    { ...shown, name: "[REDACTED] Umsatz.png" },
    { ...shown, name: "Umsätze.png" },
    { ...shown, name: `${"x".repeat(254)}…` },
    shown,
  ]);
});

it("redacts a name before anything is cut, and keeps none that hides a credential", () => {
  const id = message("user");
  store = buildUiStoreOverDatabase(db, {
    redactContentString: (text) => text.replaceAll("geheim", "[REDACTED]"),
  });
  store.recordTurnImages(id, [
    { ...IMAGE, name: "ge\u0000he\u200bim.png" },
    { ...IMAGE, name: `${"a".repeat(250)}😀${"b".repeat(9)}.png` },
    { ...IMAGE, name: `${"a".repeat(247)}geheim.png` },
    { ...IMAGE, name: "ge\u00adhe\u200dim.png" },
  ]);
  const [hidden, long, late, soft] = store.findMessageById(id)?.attachments ?? [];
  expect(hidden).toEqual({ id: IMAGE.id, kind: "image", sizeBytes: IMAGE.sizeBytes });
  expect(long?.name).toBe(`${"a".repeat(250)}….png`);
  expect(late?.name).toBe(`${"a".repeat(247)}[RE….png`);
  expect(soft?.name).toBeUndefined();
});

it("keeps the joiners a name is written with, and nothing that turns it round", () => {
  const id = message("user");
  store.recordTurnImages(id, [
    { ...IMAGE, name: "\u{1F468}\u200d\u{1F469}\u200d\u{1F467}.png" },
    { ...IMAGE, name: "\u0645\u06cc\u200c\u0631\u0648\u0645\u202e.png" },
    { ...IMAGE, name: "\u200d\u200c" },
    { ...IMAGE, name: `${"\u2764\ufe0f".repeat(60)}.png` },
    { ...IMAGE, name: "Umsatz\u00ad2026.png" },
  ]);
  expect(store.findMessageById(id)?.attachments?.map(({ name }) => name)).toEqual([
    "\u{1F468}\u200d\u{1F469}\u200d\u{1F467}.png",
    "\u0645\u06cc\u200c\u0631\u0648\u0645.png",
    undefined,
    `${"\u2764\ufe0f".repeat(60)}.png`,
    undefined,
  ]);
});

it("lists pictures before documents and marks a cut document", () => {
  const document = {
    id: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
    displayName: "Angebot.pdf",
    mimeType: "application/pdf",
    sizeBytes: 900,
    extractedBytes: 4,
    truncated: true,
    text: "body",
  };
  const { id } = store.createMessage({
    chatId,
    role: "user",
    content: "synthetic",
    timestamp: 2,
    runId: undefined,
    workflowId: undefined,
    workflowStatus: undefined,
    shortResult: undefined,
    taskType: undefined,
    documentContext: [document],
  });
  store.recordTurnImages(id, [IMAGE]);
  expect(store.listMessages(chatId).find((row) => row.id === id)?.attachments).toEqual([
    { id: IMAGE.id, kind: "image", sizeBytes: IMAGE.sizeBytes },
    { id: document.id, kind: "document", name: "Angebot.pdf", sizeBytes: 900, truncated: true },
  ]);
});

it("keeps a conversation readable when only its pictures' row is damaged", () => {
  const id = message("user");
  db.prepare("UPDATE chat_messages SET turn_images_json = ? WHERE id = ?").run("not json", id);
  const records: ServerDiagnosticRecord[] = [];
  const spy = vi
    .spyOn(defaultServerDiagnosticSink, "record")
    .mockImplementation((record) => records.push(record));
  try {
    const read = store.findMessageById(id);
    expect(read?.content).toBe("synthetic");
    expect(read?.attachments).toBeUndefined();
  } finally {
    spy.mockRestore();
  }
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({
    operation: "store.messages.turn-images.read",
    message: "turn-images-row-dropped",
  });
  expect(JSON.stringify(records)).not.toContain("not json");
});

it("keeps as many images as one question may carry", () => {
  const id = message("user");
  const images = Array.from({ length: 16 }, () => IMAGE);
  store.recordTurnImages(id, images);
  expect(store.readTurnImages(id)).toEqual(images);
});

it("refuses an answer, a missing message and an unbounded or foreign descriptor", () => {
  const id = message("user");
  expect(() => {
    store.recordTurnImages(message("assistant"), [IMAGE]);
  }).toThrow("not found");
  expect(() => {
    store.recordTurnImages("missing", [IMAGE]);
  }).toThrow("not found");
  const hostile: readonly (readonly ChatTurnImage[])[] = [
    [],
    Array.from({ length: 17 }, () => IMAGE),
    [{ ...IMAGE, id: "private.png" }],
    [{ ...IMAGE, attachmentRef: "/etc/passwd" }],
    [{ ...IMAGE, mimeType: "image/svg+xml" }],
    [{ ...IMAGE, sizeBytes: 0 }],
    [{ ...IMAGE, sha256: "short" }],
  ];
  for (const images of hostile)
    expect(() => {
      store.recordTurnImages(id, images);
    }).toThrow("bounded image descriptors");
});

it.each(["not json", "[]", "{}", '[{"id":"x"}]'])(
  "fails closed on a damaged row instead of forgetting the images: %s",
  (raw) => {
    const id = message("user");
    db.prepare("UPDATE chat_messages SET turn_images_json = ? WHERE id = ?").run(raw, id);
    expect(() => store.readTurnImages(id)).toThrow("Stored turn images are invalid.");
  },
);

it("adds the column to an existing database without touching its messages", () => {
  const id = message("user");
  rewindSchemaFixture(db, 112);
  runMigrations(db);
  expect(store.findMessageById(id)?.content).toBe("synthetic");
  expect(store.readTurnImages(id)).toEqual([]);
});

// Built from pieces, so no scanner takes the fixtures for credentials.
const TOKENS = [
  `ghp_${"0123456789abcdefghij".repeat(2)}`,
  `sk-${"Ab3".repeat(16)}`,
  `Bearer ${"Zx9".repeat(12)}`,
];
const HIDDEN_SIGNS = "\t\n\u0000\u00ad\u200b\u200c\u200d\u2028\u202e\ufe0f".split("");

/** The longest stretch of the token's own characters the kept name still shows. */
function keptOf(token: string, name: string): number {
  const visible = name.replace(/[^\x20-\x7e]/gu, "");
  let longest = 0;
  for (let from = 0; from < token.length; from += 1)
    while (visible.includes(token.slice(from, from + longest + 1)) && from + longest < token.length)
      longest += 1;
  return longest;
}

it.each(["preserve", "redact"] as const)(
  "stores no part of a credential that hidden characters stand in or around (%s)",
  async (policy) => {
    store = buildUiStoreOverDatabase(db, {
      redactContentString: (text) => redactContent(text, policy),
    });
    await checkProperty({
      name: "a name's hidden characters never carry a credential past the redactor",
      generate: (random) => {
        const token = random.pick(TOKENS);
        const at = [0, 1].map(() => random.integer(0, token.length)).sort((a, b) => a - b);
        const [first = 0, second = 0] = at;
        const sign = (): string => random.pick(HIDDEN_SIGNS);
        const spaced = random.pick([token, token.replace(" ", sign())]);
        return {
          token,
          // A hidden character always parts the word before from the credential.
          name:
            random.pick(["", `backup${sign()}`, "\u{1F468}\u200d\u{1F469} "]) +
            spaced.slice(0, first) +
            sign() +
            spaced.slice(first, second) +
            sign() +
            spaced.slice(second) +
            random.pick([".png", `${sign()}x.png`, ""]),
        };
      },
      property: ({ token, name }) => {
        const id = message("user");
        store.recordTurnImages(id, [{ ...IMAGE, name }]);
        const shown = store.findMessageById(id)?.attachments?.[0]?.name ?? "";
        // "Bearer " alone names no secret.
        expect(keptOf(token, shown)).toBeLessThan(8);
      },
    });
  },
);

it("keeps no name in which only a hidden character parts a secret in another script", () => {
  // The redactor is told this secret; the hidden character after a letter of its script is allowed.
  const secret = "\u0645\u06cc\u0631\u0648\u0645\u0645\u06cc\u0631\u0648\u0645";
  store = buildUiStoreOverDatabase(db, {
    redactContentString: (text) => redactContent(text, "redact", [secret]),
  });
  const id = message("user");
  const name = `${secret.slice(0, 4)}\u200c${secret.slice(4)}.png`;
  store.recordTurnImages(id, [{ ...IMAGE, name }]);
  expect(store.findMessageById(id)?.attachments?.[0]?.name).toBeUndefined();
});

it("says in the log that a name was not kept, and nothing of the name", () => {
  const records: ServerDiagnosticRecord[] = [];
  const spy = vi
    .spyOn(defaultServerDiagnosticSink, "record")
    .mockImplementation((record) => records.push(record));
  try {
    const images = ["Umsatz\u00ad2026.png", "Umsatz.png", "\u200b"];
    store.recordTurnImages(
      message("user"),
      images.map((name) => ({ ...IMAGE, name })),
      "turn-correlation-0001",
    );
  } finally {
    spy.mockRestore();
  }
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({
    correlationId: "turn-correlation-0001",
    operation: "store.messages.turn-images.record",
    message: "turn-image-name-withheld",
  });
  expect(JSON.stringify(records)).not.toContain("Umsatz");
});
