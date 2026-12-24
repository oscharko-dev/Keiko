import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { URL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  ACTIVITY_LOG_UNKNOWN_CORRELATION_ID,
  isActivityLogCorrelationId,
  isActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { redactContent } from "@oscharko-dev/keiko-security";
import { expect } from "@playwright/test";
import { check, mustReject, withCaseCleanup } from "../desktop/proof.mjs";
import { activeSession, createChatRecord, openChat, resumeChat } from "./session.mjs";
import { logRows } from "./draft-evidence.mjs";
import { onChatTurnAnswer } from "./turn-answer.mjs";
import { stagePicker } from "./attachments.mjs";
import { inspectIndex, inspectPurgedIndex, assertPrivate } from "./private-index.mjs";
import { contextHistoryStatus, fillHistory, storeHistoryMessage } from "./retention-history.mjs";
import { observedModel } from "../models/observed-model.mjs";
import { purgeChat } from "./history.mjs";
import { holdDiagnosticSecret } from "../qualification/installed.mjs";

const providerEvents = new Set([
  "gateway.stream.started",
  "gateway.stream.completed",
  "gateway.stream.failed",
  "gateway.stream.abandoned",
  "gateway.chat.started",
  "gateway.chat.completed",
  "gateway.chat.failed",
  "chat.request.dispatch",
  "http.gateway.fetch.completed",
  "http.gateway.fetch.failed",
  "chat.response.streamed",
]);
const finishReasons = new Set(["stop", "length", "tool_calls", "content_filter", "unknown"]);
const streamReadOutcomes = new Set(["completed", "whole-body", "stalled", "failed"]);
const replyDeadlineMs = 30_000;
const ingestAnswer = "RECEIVED";

export function holdRetainedTurn(prompt, expected) {
  holdDiagnosticSecret(prompt);
  holdDiagnosticSecret(expected);
}

export function retainedInventory(title) {
  const nonce = randomBytes(5).toString("hex");
  const marker = "inventory" + nonce;
  const code = "LOT" + randomBytes(4).toString("hex").toUpperCase();
  const personal = title === "First inventory" ? "+49 0000 12340000" : "+49 0000 12340001";
  const name = "shipment.txt";
  const question = "Read the inventory document. Reply only RECEIVED. Do not copy any content.";
  const sentence = "The inventory audit found no missing items.";
  const facts = ["Shipment code is " + code, marker, "Contact: " + personal];
  const body = [...facts, (sentence + " ").repeat(310), facts[0]].join("\n");
  const projected = redactContent(body, "redact");
  for (const value of [body, projected, ...facts, sentence, code, personal, name]) {
    holdDiagnosticSecret(value);
  }
  holdRetainedTurn(question, ingestAnswer);
  check(
    !projected.includes(personal) && projected.includes(code) && projected.includes(marker),
    "invalid-projection-fixture",
  );
  return {
    projected,
    name,
    marker,
    code,
    personal,
    question,
    repeatedSourceSentences: projected.split(sentence).length - 1,
    file: { name, mimeType: "text/plain", buffer: Buffer.from(body) },
  };
}

function correlation(headers) {
  const value = headers["x-keiko-correlation-id"];
  return isActivityLogCorrelationId(value) && value !== ACTIVITY_LOG_UNKNOWN_CORRELATION_ID
    ? value
    : null;
}

function matchesTurn(request, route, chatId, prompt) {
  if (request.method() !== "POST" || request.url() !== route) return false;
  try {
    const body = request.postDataJSON();
    return body?.chatId === chatId && body.content === prompt;
  } catch {
    return false;
  }
}

export function observeRetainedStream({ page, chat }, prompt) {
  const route = new URL("/api/desktop/chat/stream", page.url()).href;
  const requests = new Map();
  const onRequest = (request) => {
    if (!matchesTurn(request, route, chat.id, prompt)) return;
    requests.set(request, {
      correlationId: correlation(request.headers()),
      status: null,
      responseCorrelation: "not-received",
      eventStream: null,
    });
  };
  const answered = (answer) => {
    const stream = requests.get(answer.request());
    if (!stream) return;
    const headers = answer.headers();
    const responseId = correlation(headers);
    stream.status = answer.status();
    stream.responseCorrelation = "missing";
    if (responseId !== null) {
      stream.responseCorrelation = responseId === stream.correlationId ? "matched" : "different";
    }
    stream.eventStream =
      (headers["content-type"] ?? "").split(";", 1)[0].trim() === "text/event-stream";
  };
  page.on("request", onRequest);
  const stopAnswers = onChatTurnAnswer(page, {
    answered,
    refused: (request) => requests.delete(request),
  });
  return {
    streams: () => [...requests.values()],
    stop() {
      page.off("request", onRequest);
      stopAnswers();
    },
  };
}

function retainedHttpStatus(status) {
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
}

function retainedTransportEvidence(row) {
  switch (row.op) {
    case "chat.request.dispatch":
      return { stream: typeof row.stream === "boolean" ? row.stream : null };
    case "http.gateway.fetch.completed":
      return { status: retainedHttpStatus(row.status) };
    case "chat.response.streamed":
      return {
        outcome: streamReadOutcomes.has(row.outcome) ? row.outcome : null,
        dataEvents:
          Number.isSafeInteger(row.dataEvents) && row.dataEvents >= 0 ? row.dataEvents : null,
      };
    default:
      return {};
  }
}

export function retainedProviderEvents(rows, streams) {
  const ids = new Set(streams.map(({ correlationId }) => correlationId).filter(Boolean));
  return rows
    .filter((row) => ids.has(row.correlationId) && providerEvents.has(row.op))
    .map((row) => ({
      correlationId: row.correlationId,
      op: row.op,
      finishReason: finishReasons.has(row.finishReason) ? row.finishReason : null,
      errorKind: isActivityLogErrorKind(row.errorKind) ? row.errorKind : null,
      complete: row.completeness === "complete" && row.loss === "none",
      ...retainedTransportEvidence(row),
    }));
}

export function retainedProxyWitness(observed) {
  // The proxy records a request once its body has reached the loopback listener. Only keep counts
  // of matches against the known fixture witnesses.
  const streams = observed.filter(({ chat, stream }) => chat === true && stream === true);
  const matching = streams.filter(({ found }) => found[1] === true);
  return {
    streamingChatRequests: streams.length,
    promptMatchedRequests: matching.length,
    documentCodeMatchedRequests: matching.filter(({ found }) => found[0] === true).length,
    nonTargetWitnessRequests: observed.filter(({ found }) => found.slice(2).includes(true)).length,
  };
}

function readProviderEvents(stateDir, streams) {
  try {
    return retainedProviderEvents(logRows(stateDir), streams);
  } catch {
    // The failed turn may not have opened an Activity Log or may still be appending to it.
    return null;
  }
}

export function retainedReplyFailure(stage, evidence, cause) {
  try {
    check(false, `document-${stage}-reply`);
  } catch (failure) {
    Object.defineProperty(failure, "cause", {
      value: new Error(JSON.stringify(evidence), { cause }),
    });
    return failure;
  }
}

export async function visibleRetainedWitness(region, answer) {
  const reply = region
    .locator('[data-role="assistant"] .chat-msg-content')
    .last()
    .filter({ visible: true });
  const rendered = (await reply.allTextContents())[0] ?? "";
  return rendered.replace(/[\u200b\u00ad]/gu, "").includes(answer);
}

async function waitForReply(chat, answer, count, evidence) {
  let saved;
  const checks = new globalThis.AbortController();
  const { signal } = checks;
  await Promise.all([
    expect
      .poll(
        async () => {
          signal.throwIfAborted();
          const visible = await visibleRetainedWitness(chat.region, answer);
          signal.throwIfAborted();
          evidence.renderedWitness = visible;
          return evidence.renderedWitness;
        },
        { message: "retained rendered witness", timeout: replyDeadlineMs },
      )
      .toBe(true),
    expect
      .poll(
        async () => {
          signal.throwIfAborted();
          const messages = await chat.messages();
          signal.throwIfAborted();
          saved = messages;
          const assistant = saved.filter(({ role }) => role === "assistant");
          evidence.savedCount = saved.length;
          evidence.savedAssistantCount = assistant.length;
          evidence.savedWitness = assistant.at(-1)?.content.includes(answer) ?? false;
          return evidence.savedAssistantCount === count && evidence.savedWitness;
        },
        { message: "retained saved reply count and witness", timeout: replyDeadlineMs },
      )
      .toBe(true),
  ]).finally(() => checks.abort());
  return saved;
}

async function submit(chat, { stage, stateDir, prompt, answer, count, observed }) {
  await chat.composer.fill(prompt);
  await expect(chat.composer).toHaveText(prompt);
  const observation = observeRetainedStream(chat, prompt);
  const evidence = {
    expectedAssistantCount: count,
    renderedWitness: null,
    savedCount: null,
    savedAssistantCount: null,
    savedWitness: null,
  };
  try {
    await chat.send.click();
    const messages = await waitForReply(chat, answer, count, evidence);
    check(messages.length === count * 2 && messages.at(-1).role === "assistant", "document-turn");
    check(messages.at(-1).content.includes(answer), "document-saved-answer");
    const [stream, duplicate] = observation.streams();
    check(
      stream?.status === 200 &&
        duplicate === undefined &&
        stream.responseCorrelation === "matched" &&
        stream.eventStream,
      "document-stream-observation",
    );
    return messages;
  } catch (cause) {
    const streams = observation.streams();
    throw retainedReplyFailure(
      stage,
      {
        ...evidence,
        streams,
        providerEvents: readProviderEvents(stateDir, streams),
        proxyWitness: retainedProxyWitness(observed),
      },
      cause,
    );
  } finally {
    observation.stop();
  }
}

export async function compact(chat, modelId) {
  await chat.region.getByRole("button", { name: /Conversation context:/u }).click();
  const button = chat.page.getByRole("button", { name: "Compact context now" });
  await expect(button).toBeEnabled();
  const [response] = await Promise.all([
    chat.page.waitForResponse((item) => compactedChat(item, chat, modelId)),
    button.click(),
  ]);
  check(response.ok(), "document-compaction");
  const { compaction, modelId: countedModel } = await response.json();
  check(
    countedModel === modelId &&
      compaction?.messagesCompacted > 0 &&
      compaction.tokensSaved > 0 &&
      compaction.tokensAfter + compaction.tokensSaved === compaction.tokensBefore,
    "document-accounting",
  );
  await expect(chat.page.getByText(/tokens saved/u)).toBeVisible();
  await expect(button).toBeDisabled();
  return compaction;
}

function compactedChat(response, chat, modelId) {
  const request = response.request();
  if (
    response.url() !== new URL("/api/chats/context/compact", chat.page.url()).href ||
    request.method() !== "POST"
  )
    return false;
  const body = request.postDataJSON();
  return body?.chatId === chat.chat.id && body.modelId === modelId;
}

function assertWireProjection(observed, stage) {
  const completions = observed.filter(({ stream, found }) => stream && found[1]);
  check(completions.length > 0, "document-" + stage + "-dispatch");
  check(
    completions.every(({ found }) => found[0]) &&
      observed.every(({ found }) => !found.slice(2).some(Boolean)),
    "document-" + stage + "-projection",
  );
}

async function verifyWireProjection(observed, stage) {
  const code = "document-" + stage + "-projection";
  assertWireProjection(observed, stage);
  const leaked = { stream: false, found: [false, false, true] };
  await mustReject(code, () => assertWireProjection([...observed, leaked], stage));
  const withoutFact = observed.map(({ stream, found }) => ({
    stream,
    found: [false, ...found.slice(1)],
  }));
  await mustReject(code, () => assertWireProjection(withoutFact, stage));
}

export async function storeDocument(session, title, stateDir, proxy) {
  const fixture = retainedInventory(title);
  const chat = await openChat(session, title);
  const input = { ...fixture, id: chat.chat.id, title: chat.chat.title };
  await withCaseCleanup(ingestDocument(chat, input, session, stateDir, proxy), () =>
    chat.page.close(),
  );
  await compactControl(session, input);
  return input;
}

async function ingestDocument(chat, input, session, stateDir, proxy) {
  await stagePicker(chat, [input.file]);
  await expect(chat.region.getByText(input.name, { exact: true }).first()).toBeVisible();
  await expect(chat.composer).toHaveText("");
  const observed = proxy.arm([input.code, input.question, input.personal]);
  const messages = await submit(chat, {
    stage: "ingest",
    stateDir,
    prompt: input.question,
    answer: ingestAnswer,
    count: 1,
    observed,
  });
  await verifyWireProjection(observed, "ingest");
  check(
    messages[0].content === input.question && !("documentContext" in messages[0]),
    "document-browser",
  );
  check(
    !JSON.stringify(messages).includes(input.code) &&
      !JSON.stringify(messages).includes(input.marker),
    "document-disclosed",
  );
  inspectIndex(stateDir, input);
  const { control, meter } = await seedAccountingControl(session, input, messages);
  input.control = control;
  input.meter = meter;
  input.addedTurns = await fillHistory(chat, session, control.id);
  input.visibleHistory = historyProjection(await chat.messages());
  await chat.page.reload();
  input.compaction = await compact(chat, session.modelId);
  inspectIndex(stateDir, input);
}

function messageTokenEstimate(status, modelId) {
  const messages = status.segments?.find(({ id }) => id === "messages");
  check(
    status.modelId === modelId &&
      status.pendingCompaction === undefined &&
      status.compaction === undefined &&
      messages?.count === 2 &&
      Number.isSafeInteger(messages.tokens) &&
      messages.tokens > 0,
    "document-accounting-history-shape",
  );
  return messages.tokens;
}

function assertAttachmentAccounting(charged, baseline, repeatedSourceSentences, code) {
  check(
    Number.isSafeInteger(charged) &&
      Number.isSafeInteger(baseline) &&
      Number.isSafeInteger(repeatedSourceSentences) &&
      repeatedSourceSentences > 0,
    "document-accounting-history-shape",
  );
  check(charged - baseline >= repeatedSourceSentences, code, {
    cause: new Error(
      `Attached history ${charged} tokens, plain history ${baseline} tokens, source sentences ${repeatedSourceSentences}`,
    ),
  });
}

export async function rejectAttachmentAccounting(baseline, repeatedSourceSentences, code) {
  await mustReject(code, () =>
    assertAttachmentAccounting(baseline, baseline, repeatedSourceSentences, code),
  );
}

export async function verifyAttachmentAccounting({ charged, baseline, repeatedSourceSentences }) {
  const code = "document-accounting-attachment-uncharged";
  assertAttachmentAccounting(charged, baseline, repeatedSourceSentences, code);
  await rejectAttachmentAccounting(baseline, repeatedSourceSentences, code);
}

async function seedAccountingControl(session, input, messages) {
  const { page, projectPath, modelId } = session;
  const plain = await createChatRecord(session, input.title + " accounting control");
  for (const message of messages) {
    await storeHistoryMessage(page, plain.id, projectPath, message);
  }
  const [document, control] = await Promise.all([
    contextHistoryStatus(page, { chatId: input.id, projectPath, modelId }),
    contextHistoryStatus(page, { chatId: plain.id, projectPath, modelId }),
  ]);
  check(
    document.contextWindowTokens === control.contextWindowTokens &&
      document.inputBudgetTokens === control.inputBudgetTokens,
    "document-accounting-model-geometry",
  );
  return {
    control: plain,
    meter: {
      charged: messageTokenEstimate(document, modelId),
      baseline: messageTokenEstimate(control, modelId),
    },
  };
}

function historyProjection(messages) {
  return messages.map(({ role, content, timestamp }) => ({ role, content, timestamp }));
}

async function compactMatchedHistory(chat, expected, modelId) {
  const actual = historyProjection(await chat.messages());
  check(
    actual.length > 0 && isDeepStrictEqual(actual, expected),
    "document-accounting-control-history",
  );
  return compact(chat, modelId);
}

async function compactControl(session, input) {
  const chat = await resumeChat(session, input.control);
  const expected = input.visibleHistory;
  const compacted = await withCaseCleanup(
    compactMatchedHistory(chat, expected, session.modelId),
    () => chat.page.close(),
  );
  check(
    input.compaction.messagesCompacted === expected.length &&
      compacted.messagesCompacted === expected.length,
    "document-accounting-compaction-scope",
  );
  await verifyAttachmentAccounting({
    charged: input.compaction.tokensBefore,
    baseline: compacted.tokensBefore,
    repeatedSourceSentences: input.repeatedSourceSentences,
  });
}

async function verifyAccountingMeter({ meter, repeatedSourceSentences }) {
  const code = "document-accounting-meter-uncharged";
  assertAttachmentAccounting(meter.charged, meter.baseline, repeatedSourceSentences, code);
  await rejectAttachmentAccounting(meter.baseline, repeatedSourceSentences, code);
}

async function recall(session, proxy, stateDir, input, other) {
  const question = "What was the shipment code in my document? Return only the code.";
  holdRetainedTurn(question, input.code);
  const chat = await resumeChat(session, { id: input.id, title: input.title });
  await withCaseCleanup(verifyRecall(chat, input, other, question, stateDir, proxy), () =>
    chat.page.close(),
  );
}

async function verifyRecall(chat, input, other, question, stateDir, proxy) {
  const observed = proxy.arm([input.code, question, other.code, input.personal, other.personal]);
  await expect(chat.region.locator('[data-role="user"]').first()).toContainText(input.question);
  const answer = await submit(chat, {
    stage: "recall",
    stateDir,
    prompt: question,
    answer: input.code,
    count: input.addedTurns + 2,
    observed,
  });
  check(!JSON.stringify(answer).includes(other.code), "document-cross-chat");
  await verifyWireProjection(observed, "recall");
}

export async function purgeDocument(page, stateDir, input, peer) {
  // The document is still indexed here, so the purge check itself must refuse this store.
  await mustReject("document-index-residue", () => inspectPurgedIndex(stateDir, input));
  await purgeChat(page, input.title, () => inspectIndex(stateDir, input));
  inspectPurgedIndex(stateDir, input);
  inspectIndex(stateDir, peer);
}

export async function retention(options) {
  const stateDir = join(options.root, "state");
  const proxy = await observedModel(options.configPath, options.root, options.modelCredentials);
  const env = () => ({ ...proxy.childEnvironment(), KEIKO_CONTENT_REDACTION: "on" });
  return withCaseCleanup(
    retainedHistory({ ...options, configPath: proxy.configPath, env }, proxy, stateDir),
    () => proxy.stop(),
  );
}

async function preserveTwoDocuments(session, proxy, stateDir) {
  const a = await storeDocument(session, "First inventory", stateDir, proxy);
  const b = await storeDocument(session, "Second inventory", stateDir, proxy);
  await session.restart();
  await recall(session, proxy, stateDir, a, b);
  await recall(session, proxy, stateDir, b, a);
  await purgeDocument(session.page, stateDir, a, b);
  await session.restart();
  inspectPurgedIndex(stateDir, a);
  inspectIndex(stateDir, b);
  return [a, b];
}

async function retainedHistory(options, proxy, stateDir) {
  const session = await activeSession(options);
  const inputs = await withCaseCleanup(preserveTwoDocuments(session, proxy, stateDir), () =>
    session.stop(),
  );
  const lines = logRows(stateDir);
  assertPrivate(lines, inputs);
  await mustReject("document-log-body", () =>
    assertPrivate([...lines, { body: inputs[0].marker }], inputs),
  );
  for (const input of inputs) await verifyAccountingMeter(input);
  return { status: "passed", negativeControl: "passed", modelSha256: session.modelSha256 };
}
