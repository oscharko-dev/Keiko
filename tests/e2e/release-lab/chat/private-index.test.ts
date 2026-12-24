import type { Buffer } from "node:buffer";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { nullSecurityLogSink } from "@oscharko-dev/keiko-security";
import { protectWindowsOwnerPrivateFile } from "@oscharko-dev/keiko-security/windows-owner-private";
import { expect, it } from "vitest";
// Load the drivers with the suite. A first import inside a case would count against its time limit.
import "../../../../scripts/testing/release-lab/chat/retention.mjs";
import {
  assertPrivate,
  assertProjection,
  inspectIndex,
  inspectPurgedIndex,
} from "../../../../scripts/testing/release-lab/chat/private-index.mjs";
import {
  failureCode,
  withCaseCleanup,
} from "../../../../scripts/testing/release-lab/desktop/proof.mjs";
import { privateFailureCapture } from "../../../../scripts/testing/release-lab/qualification/installed.mjs";

const input = {
  marker: "inventory01",
  code: "LOT0001",
  question: "Send a receipt",
  personal: "+49 30 23125000",
  projected: "inventory01 LOT0001",
  name: "inventory.txt",
};
const doc = { displayName: input.name, text: input.marker + " " + input.code };
it("LAB-0023 keeps private content separate from the prompt and rejects an unredacted projection", () => {
  const value = { content: input.question, documents: [doc] };
  expect(() => {
    assertProjection(value, input);
  }).not.toThrow();
  for (const delta of [
    { content: doc.text },
    { documents: [{ ...doc, text: doc.text + " extra" }] },
    { documents: [] },
    { documents: [doc, doc] },
    { documents: [{ ...doc, text: doc.text + input.personal }] },
    { documents: [{ ...doc, text: "different" }] },
  ]) {
    expect(() => {
      assertProjection({ ...value, ...delta }, input);
    }).toThrow();
  }
});
it("checks both private documents against every diagnostic field", () => {
  const peer = { ...input, marker: "inventory02" };
  expect(() => {
    assertPrivate([{ count: 2 }], [input, peer]);
  }).not.toThrow();
  for (const value of [peer.marker, input.question, input.code, input.personal]) {
    expect(() => {
      assertPrivate([{ extra: { value } }], [input, peer]);
    }).toThrow("document-log-body");
  }
});

interface RetainedStream {
  correlationId: string | null;
  status: number | null;
  responseCorrelation: string;
  eventStream: boolean | null;
}

interface ReplyLocator {
  last(): ReplyLocator;
  filter(options: { visible: boolean }): ReplyLocator;
  allTextContents(): Promise<string[]>;
}

interface ReplyRegion {
  locator(selector: string): ReplyLocator;
}

interface RetentionDriver {
  retainedInventory(title: string): {
    code: string;
    marker: string;
    personal: string;
    question: string;
    projected: string;
    file: { buffer: Buffer };
  };
  holdRetainedTurn(prompt: string, expected: string): void;
  observeRetainedStream(
    chat: { page: EventEmitter & { url(): string }; chat: { id: string } },
    prompt: string,
  ): { streams(): RetainedStream[]; stop(): void };
  retainedProviderEvents(rows: readonly object[], streams: readonly RetainedStream[]): unknown;
  retainedProxyWitness(observed: readonly object[]): unknown;
  retainedReplyFailure(stage: "ingest" | "recall", evidence: object, cause: Error): Error;
  visibleRetainedWitness(region: ReplyRegion, answer: string): Promise<boolean>;
  verifyAttachmentAccounting(input: {
    charged: number;
    baseline: number;
    repeatedSourceSentences: number;
  }): Promise<void>;
}

async function retentionDriver(): Promise<RetentionDriver> {
  return (await import("../../../../scripts/testing/release-lab/chat/retention.mjs")) as unknown as RetentionDriver;
}

it("LAB-0023 rejects history that accounts for only the visible attachment prompt", async () => {
  const driver = await retentionDriver();
  const baseline = 41;
  const repeatedSourceSentences = 310;
  await expect(
    driver.verifyAttachmentAccounting({ charged: 351, baseline, repeatedSourceSentences }),
  ).resolves.toBeUndefined();
  for (const charged of [41, 350]) {
    await expect(
      driver.verifyAttachmentAccounting({ charged, baseline, repeatedSourceSentences }),
    ).rejects.toThrow("document-accounting-attachment-uncharged");
  }
});

function scriptedReplyLocator(
  replies: readonly { content: string; visible: boolean }[],
): ReplyLocator {
  return {
    last(): ReplyLocator {
      return scriptedReplyLocator(replies.slice(-1));
    },
    filter({ visible }): ReplyLocator {
      return scriptedReplyLocator(replies.filter((reply) => reply.visible === visible));
    },
    allTextContents(): Promise<string[]> {
      return Promise.resolve(replies.map((reply) => reply.content));
    },
  };
}

it("LAB-0023 rejects hidden and older matching replies with a scripted locator", async () => {
  const driver = await retentionDriver();
  const visible = { content: input.code, visible: true };
  const hidden = { content: input.code, visible: false };
  const current = { content: "Still responding", visible: true };
  const region = (last: typeof visible): ReplyRegion => ({
    locator(): ReplyLocator {
      return scriptedReplyLocator([visible, last]);
    },
  });
  await expect(driver.visibleRetainedWitness(region(hidden), input.code)).resolves.toBe(false);
  await expect(driver.visibleRetainedWitness(region(current), input.code)).resolves.toBe(false);
  await expect(driver.visibleRetainedWitness(region(visible), input.code)).resolves.toBe(true);
});

it("LAB-0023 observes only the original same-origin stream and distinguishes a pending response", async () => {
  const driver = await retentionDriver();
  const origin = "http://127.0.0.1:1983";
  const route = origin + "/api/desktop/chat/stream";
  const page = Object.assign(new EventEmitter(), { url: () => origin + "/" });
  const id = "ui-retained-stream";
  const request = (url: string, chatId: string, content: string): object => ({
    url: (): string => url,
    method: (): string => "POST",
    postDataJSON: (): object => ({ chatId, content, documentContext: [doc] }),
    headers: (): Record<string, string> => ({ "x-keiko-correlation-id": id }),
  });
  const observation = driver.observeRetainedStream(
    { page, chat: { id: "active-chat" } },
    input.question,
  );
  const sent = request(route, "active-chat", input.question);
  try {
    page.emit("request", request(route, "other-chat", input.question));
    page.emit("request", request(route, "active-chat", "another prompt"));
    page.emit("request", request(route.replace("1983", "1984"), "active-chat", input.question));
    page.emit("request", sent);
    expect(observation.streams()).toEqual([
      { correlationId: id, status: null, responseCorrelation: "not-received", eventStream: null },
    ]);
    page.emit("response", {
      request: () => sent,
      status: () => 200,
      headers: () => ({
        "x-keiko-correlation-id": id,
        "content-type": "text/event-stream; charset=utf-8",
      }),
    });
    expect(observation.streams()).toEqual([
      { correlationId: id, status: 200, responseCorrelation: "matched", eventStream: true },
    ]);
  } finally {
    observation.stop();
  }
  expect(page.eventNames()).toEqual([]);
});

it("LAB-0023 preserves phase and cause while projecting only correlated provider codes", async () => {
  const driver = await retentionDriver();
  const id = "ui-retained-stream";
  const streams = [
    { correlationId: id, status: 200, responseCorrelation: "matched", eventStream: true },
  ];
  const common = { correlationId: id, completeness: "complete", loss: "none", body: doc.text };
  const rows = [
    { ...common, op: "gateway.stream.started" },
    { ...common, op: "chat.request.dispatch", stream: true },
    { ...common, op: "http.gateway.fetch.completed", status: 200 },
    { ...common, op: "http.gateway.fetch.completed", status: doc.text },
    { ...common, op: "chat.response.streamed", outcome: "completed", dataEvents: 2 },
    { ...common, op: "chat.response.streamed", outcome: doc.text, dataEvents: doc.text },
    { ...common, op: "gateway.stream.failed", errorKind: "timeout", finishReason: doc.text },
    { ...common, op: "gateway.stream.completed", finishReason: "stop", errorKind: doc.text },
    { ...common, op: "gateway.stream.completed", correlationId: "unrelated-stream" },
    {
      ...common,
      op: "http.gateway.fetch.completed",
      status: 200,
      correlationId: "unrelated-stream",
    },
    { ...common, op: "gateway.config.load" },
  ];
  const events = driver.retainedProviderEvents(rows, streams);
  const transport = { correlationId: id, finishReason: null, errorKind: null, complete: true };
  expect(events).toEqual([
    {
      correlationId: id,
      op: "gateway.stream.started",
      finishReason: null,
      errorKind: null,
      complete: true,
    },
    { ...transport, op: "chat.request.dispatch", stream: true },
    { ...transport, op: "http.gateway.fetch.completed", status: 200 },
    { ...transport, op: "http.gateway.fetch.completed", status: null },
    { ...transport, op: "chat.response.streamed", outcome: "completed", dataEvents: 2 },
    { ...transport, op: "chat.response.streamed", outcome: null, dataEvents: null },
    {
      correlationId: id,
      op: "gateway.stream.failed",
      finishReason: null,
      errorKind: "timeout",
      complete: true,
    },
    {
      correlationId: id,
      op: "gateway.stream.completed",
      finishReason: "stop",
      errorKind: null,
      complete: true,
    },
  ]);
  const evidence = {
    savedAssistantCount: 1,
    savedWitness: false,
    renderedWitness: true,
    streams,
    providerEvents: events,
  };
  const cause = new Error("retained saved reply count and witness");
  for (const stage of ["ingest", "recall"] as const) {
    const failure = driver.retainedReplyFailure(stage, evidence, cause);
    expect(failureCode(failure)).toBe(`document-${stage}-reply`);
    expect(failure.cause).toBeInstanceOf(Error);
    const diagnostic = failure.cause as Error;
    expect(diagnostic.cause).toBe(cause);
    expect(JSON.parse(diagnostic.message)).toEqual(evidence);
    expect(diagnostic.message).not.toContain(doc.text);
  }
});

it("LAB-0023 distinguishes the exact recall request from other proxy traffic with counts only", async () => {
  const driver = await retentionDriver();
  const matching = { chat: true, stream: true, found: [true, true, false], body: doc.text };
  const mismatched = { ...matching, found: [false, true, true] };
  const unrelated = { ...matching, found: [true, false, false] };
  const tokenCount = { ...matching, chat: false, stream: false };
  expect(driver.retainedProxyWitness([tokenCount])).toEqual({
    streamingChatRequests: 0,
    promptMatchedRequests: 0,
    documentCodeMatchedRequests: 0,
    nonTargetWitnessRequests: 0,
  });
  expect(driver.retainedProxyWitness([matching, mismatched, unrelated, tokenCount])).toEqual({
    streamingChatRequests: 3,
    promptMatchedRequests: 2,
    documentCodeMatchedRequests: 1,
    nonTargetWitnessRequests: 1,
  });
});

it("LAB-0023 retains the reply phase and every cause when multiple cleanup steps also fail", async () => {
  const driver = await retentionDriver();
  const wait = new Error("reply wait");
  const primary = driver.retainedReplyFailure("recall", { savedWitness: false }, wait);
  const page = new Error("page close");
  const session = new Error("session stop");
  const fail = (failure: Error): never => {
    throw failure;
  };
  const nested = withCaseCleanup(
    withCaseCleanup(Promise.reject(primary), () => fail(page)),
    () => fail(session),
  );
  await expect(nested).rejects.toMatchObject({
    cause: {
      cause: { cause: { cause: wait, message: '{"savedWitness":false}' } },
      errors: [page],
    },
    errors: [session],
  });
  await expect(nested.catch(failureCode)).resolves.toBe("document-recall-reply");
  await expect(withCaseCleanup(Promise.resolve(1), () => fail(page))).rejects.toBe(page);
});

interface CapturedDiagnostic {
  message: string;
  stack: string;
  cause?: CapturedDiagnostic;
}

const conciseError = "Retained reply did not settle";
const retainedFrame = "    at waitForReply (retention-case.mjs:26:9)";
const documentFrame = "    at readDocument (retention-case.mjs:14:5)";

function sensitiveFailure(driver: RetentionDriver): { failure: Error; values: string[] } {
  const first = driver.retainedInventory("First inventory");
  const peer = driver.retainedInventory("Second inventory");
  const prompt = "The private follow-up asks for the crate assignment";
  const expected = "synthetic private answer for aisle seven";
  driver.holdRetainedTurn(prompt, expected);
  const raw = first.file.buffer.toString("utf8");
  const facts = [
    first.marker,
    peer.code,
    first.personal,
    first.question,
    "RECEIVED",
    prompt,
    expected,
  ];
  const documentError = new Error(`Document context failed ${raw}`);
  documentError.stack = `Error: ${documentError.message}\n${documentFrame}`;
  const cause = new Error(`${conciseError} ${facts.join(" | ")}`, { cause: documentError });
  cause.stack = `Error: ${cause.message}\n${retainedFrame}\n${peer.projected}`;
  return {
    failure: driver.retainedReplyFailure("recall", { savedWitness: false }, cause),
    values: [raw, peer.projected, ...facts],
  };
}

function assertPrivateSidecar(sidecar: string, values: readonly string[]): void {
  expect(values.every((value) => !sidecar.includes(JSON.stringify(value).slice(1, -1)))).toBe(true);
  const { failures } = JSON.parse(sidecar) as { failures: { error: CapturedDiagnostic }[] };
  const failure = failures[0]?.error;
  const original = failure?.cause?.cause;
  if (!failure || !original?.cause) throw new Error("retained diagnostic chain is missing");
  const message =
    conciseError +
    " " +
    values
      .slice(2)
      .map(() => "[REDACTED]")
      .join(" | ");
  expect(failure.message).toBe("document-recall-reply");
  expect(original.message === message).toBe(true); // NOSONAR typescript:S5906 -- a failure must not print the value
  expect(original.stack === `Error: ${message}\n${retainedFrame}\n[REDACTED]`).toBe(true); // NOSONAR typescript:S5906 -- a failure must not print the value
  expect(original.cause.message === "Document context failed [REDACTED]").toBe(true); // NOSONAR typescript:S5906 -- a failure must not print the value
  // Compared as a boolean, so a failure does not print the value.
  const causeStackKept =
    original.cause.stack === `Error: Document context failed [REDACTED]\n${documentFrame}`;
  expect(causeStackKept).toBe(true);
}

it("LAB-0023 redacts retained text from the private sidecar while keeping nested messages and frames", async () => {
  const driver = await retentionDriver();
  const root = mkdtempSync(join(tmpdir(), "keiko-retention-capture-"));
  const output = join(root, "receipt.json");
  const capture = privateFailureCapture();
  try {
    if (process.platform === "win32") {
      protectWindowsOwnerPrivateFile(root, { securityLogSink: nullSecurityLogSink() });
    }
    const values = capture.run(() => {
      const { failure, values } = sensitiveFailure(driver);
      capture.record({ id: "LAB-0023", theme: "light" }, failure);
      return values;
    });
    expect(capture.write(output)).toBe("written");
    assertPrivateSidecar(readFileSync(output + ".errors.json", "utf8"), values);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("LAB-0023 finds document text that stays in the search index after its message is gone", () => {
  const state = mkdtempSync(join(tmpdir(), "keiko-private-index-"));
  const chat = { ...input, id: "chat-one" };
  mkdirSync(join(state, "ui"));
  const db = new DatabaseSync(join(state, "ui", "keiko-ui.db"));
  const remove = (table: string): void => {
    db.exec(`DELETE FROM ${table}`);
  };
  try {
    db.exec(
      "CREATE TABLE chat_messages (chat_id TEXT, role TEXT, content TEXT, document_context_json TEXT)",
    );
    db.prepare("INSERT INTO chat_messages VALUES (?, 'user', ?, ?)").run(
      chat.id,
      chat.question,
      JSON.stringify([doc]),
    );
    for (const table of ["chat_history_words", "chat_history_fragments"]) {
      db.exec(`CREATE VIRTUAL TABLE ${table} USING fts5(body)`);
      db.prepare(`INSERT INTO ${table} (rowid, body) VALUES (1, ?)`).run(doc.text);
    }
    expect(() => {
      inspectIndex(state, chat);
    }).not.toThrow();
    expect(() => {
      inspectIndex(state, { ...chat, id: "chat-two" });
    }).toThrow("document-stored-count");
    remove("chat_messages");
    expect(() => {
      inspectPurgedIndex(state, chat);
    }).toThrow("document-index-residue");
    remove("chat_history_words");
    expect(() => {
      inspectPurgedIndex(state, chat);
    }).toThrow("document-index-residue");
    remove("chat_history_fragments");
    expect(() => {
      inspectPurgedIndex(state, chat);
    }).not.toThrow();
  } finally {
    db.close();
    rmSync(state, { recursive: true, force: true });
  }
});
