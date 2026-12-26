// FU-1219-16.3: a conversation longer than one page stays readable to its first message, through the
// real route and the real store.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chatTurnEndAnswerFingerprint,
  type MessagesResponse,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import { buildCspHeader } from "./csp.js";
import { buildRedactor, createRunRegistry, type UiHandlerDeps } from "./index.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import { UI_HOST } from "./server.js";
import { createInMemoryUiStore, type UiStore } from "./store/index.js";
import { createPairedBrowserFixture } from "./test-support/paired-browser.js";
import { startUiTestServer } from "./ui-test-server/_support.js";

const OPERATION = "chat.messages.projected";

interface World {
  readonly tmp: string;
  readonly projectPath: string;
  readonly store: UiStore;
  readonly browser: ReturnType<typeof createPairedBrowserFixture>;
  readonly log: ReturnType<typeof createBufferedServerLogSink>;
  readonly server: Server;
  readonly base: string;
}

let world: World;

beforeEach(async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "keiko-earlier-messages-")));
  const projectPath = join(tmp, "repo");
  mkdirSync(projectPath);
  const store = createInMemoryUiStore();
  store.createProject(projectPath, "repo");
  const log = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink: log, level: "debug" }));
  const browser = createPairedBrowserFixture();
  const deps: UiHandlerDeps = {
    config: undefined,
    configPresent: false,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: (): undefined => undefined,
    store,
    codingAppSessionChannel: browser.channel,
  };
  const { server, port } = await startUiTestServer({
    staticRoot: tmp,
    csp: buildCspHeader([]),
    handlerDeps: deps,
  });
  world = {
    tmp,
    projectPath,
    store,
    browser,
    log,
    server,
    base: `http://${UI_HOST}:${String(port)}`,
  };
});

afterEach(async () => {
  await new Promise((resolve) => world.server.close(resolve));
  resetServerLogger();
  world.store.close();
  rmSync(world.tmp, { recursive: true, force: true });
});

/** Rows share timestamps in pairs, as a question and its answer can. */
function conversation(rows: number): string {
  const chat = world.store.createChat(world.projectPath, "Long", "model");
  for (let index = 0; index < rows; index += 1) {
    world.store.createMessage({
      chatId: chat.id,
      role: index % 2 === 0 ? "user" : "assistant",
      content: `row ${String(index)}`,
      timestamp: 1_000 + Math.floor(index / 2),
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
  }
  return chat.id;
}

function read(chatId: string, query: Record<string, string> = {}): Promise<Response> {
  const params = new URLSearchParams({ chatId, projectPath: world.projectPath, ...query });
  return world.browser.fetch(`${world.base}/api/chats/messages?${params.toString()}`);
}

async function page(chatId: string, query: Record<string, string> = {}): Promise<MessagesResponse> {
  const response = await read(chatId, query);
  expect(response.status).toBe(200);
  return (await response.json()) as MessagesResponse;
}

const contents = (value: MessagesResponse): readonly string[] =>
  value.messages.map((message) => message.content);
const rowNames = (from: number, to: number): readonly string[] =>
  Array.from({ length: to - from }, (_, index) => `row ${String(from + index)}`);

describe("reading a long conversation back to its first message", () => {
  it("reaches every row exactly once and in order, beyond the default page", async () => {
    const chatId = conversation(405);
    const newest = await page(chatId);
    expect(contents(newest)).toEqual(rowNames(205, 405));

    let all = contents(newest);
    let cursor = newest.earlierCursor;
    const sizes: number[] = [];
    while (cursor !== undefined) {
      const earlier = await page(chatId, { before: cursor });
      sizes.push(earlier.messages.length);
      all = [...contents(earlier), ...all];
      cursor = earlier.earlierCursor;
    }
    expect(sizes).toEqual([200, 5]);
    expect(all).toEqual(rowNames(0, 405));
  });

  it("splits a pair that shares one timestamp without losing or repeating a row", async () => {
    const chatId = conversation(6);
    const newest = await page(chatId, { limit: "3" });
    expect(contents(newest)).toEqual(rowNames(3, 6));
    const earlier = await page(chatId, { limit: "3", before: newest.earlierCursor ?? "" });
    expect(contents(earlier)).toEqual(rowNames(0, 3));
    expect(earlier.earlierCursor).toBeUndefined();
  });

  it("offers nothing earlier when the page holds the whole conversation", async () => {
    expect((await page(conversation(200))).earlierCursor).toBeUndefined();
    expect((await page(conversation(0))).earlierCursor).toBeUndefined();
  });

  it("refuses a boundary from another conversation or from nowhere", async () => {
    const other = await page(conversation(3));
    const chatId = conversation(3);
    for (const before of [other.messages[1]?.id ?? "", "unknown", ""]) {
      expect((await read(chatId, { before })).status).toBe(404);
    }
  });

  it("records an earlier read by counts only, and the ordinary read not at all", async () => {
    const chatId = conversation(5);
    const newest = await page(chatId, { limit: "2" });
    expect(world.log.events.filter((event) => event.op === OPERATION)).toEqual([]);
    await page(chatId, { limit: "2", before: newest.earlierCursor ?? "" });
    const events = world.log.events.filter((event) => event.op === OPERATION);
    expect(events).toHaveLength(1);
    const [event] = events;
    if (event === undefined) throw new TypeError("Expected the earlier-read line.");
    expect(event.extra).toEqual({
      messageCount: 2,
      omittedDocumentCount: 0,
      earlierRemaining: true,
      completeness: "complete",
      loss: "none",
    });
    expect(
      expectActivityLogProof(
        "chat.messages.projected.document-context",
        formatActivityLogProofLine(event),
      ),
    ).toMatchObject({ messageCount: 2, earlierRemaining: true });
    await page(chatId, { limit: "4", before: newest.earlierCursor ?? "" });
    expect(world.log.events.filter((line) => line.op === OPERATION).at(-1)?.extra).toMatchObject({
      messageCount: 3,
      earlierRemaining: false,
    });
  });

  it("records how many rows a page took in to reach the question of a cut answer (#4885)", async () => {
    const chatId = conversation(6);
    const [question, , , , , answer] = world.store.listMessages(chatId);
    const record = {
      reason: "length",
      answer: chatTurnEndAnswerFingerprint(answer?.content ?? ""),
    } as const;
    world.store.updateChatToolTranscript(
      question?.id ?? "",
      { kind: "answer-cut", cut: record },
      "cut",
    );
    await page(chatId, { limit: "1" });
    expect(world.log.events.filter((line) => line.op === OPERATION).at(-1)?.extra).toEqual({
      messageCount: 6,
      omittedDocumentCount: 0,
      reachedBackRows: 5,
      completeness: "complete",
      loss: "none",
    });
  });

  it("says what lies before an earlier page that also reached back (#4885)", async () => {
    const chatId = conversation(8);
    const rows = world.store.listMessages(chatId);
    const record = {
      reason: "length",
      answer: chatTurnEndAnswerFingerprint(rows[5]?.content ?? ""),
    } as const;
    world.store.updateChatToolTranscript(
      rows[2]?.id ?? "",
      { kind: "answer-cut", cut: record },
      "cut",
    );
    const read = await page(chatId, { limit: "2", before: rows[6]?.id ?? "" });
    expect(contents(read)).toEqual(rowNames(2, 6));
    expect(world.log.events.filter((line) => line.op === OPERATION).at(-1)?.extra).toMatchObject({
      earlierRemaining: true,
      reachedBackRows: 2,
    });
    expect(read.earlierCursor).toBe(rows[2]?.id);
    const first = await page(chatId, { limit: "2", before: read.earlierCursor ?? "" });
    expect(first.earlierCursor).toBeUndefined();
  });
});
