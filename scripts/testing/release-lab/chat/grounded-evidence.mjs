import { Buffer } from "node:buffer";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, posix, win32 } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { URL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { expect } from "@playwright/test";
import {
  canonicalDesktopChatTurnReferenceSeed,
  isGroundingScopeIdentity,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  ACTIVITY_LOG_UNKNOWN_CORRELATION_ID,
  isActivityLogCorrelationId,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { createNodeEvidenceStore, loadEvidence } from "@oscharko-dev/keiko-evidence";
import { countGatewayPromptTokens } from "@oscharko-dev/keiko-model-gateway/internal/prompt-token-accounting";
import { assertTheme } from "../desktop/chat.mjs";
import { browserContext, startInstalledDesktop } from "../desktop/installed-desktop.mjs";
import { answerCopied, answerNotCopied, errorNotice } from "../desktop/notice-text.mjs";
import {
  check,
  failureCode,
  mustReject,
  settleCaseCleanup,
  withCaseCleanup,
} from "../desktop/proof.mjs";
import { trackFilesReadRoutes } from "../files/evidence.mjs";
import { mockBarrier, sendFixtureChatAnswer } from "../models/mock-barrier.mjs";
import { observedModel } from "../models/observed-model.mjs";
import { holdDiagnosticSecret } from "../qualification/installed.mjs";
import { speechPreparationFixture } from "./attachments.mjs";
import { logRows } from "./draft-evidence.mjs";
import { purgeChat } from "./history.mjs";
import { answerToChatTurn, onChatTurnAnswer, waitForChatTurn } from "./turn-answer.mjs";
import {
  activate,
  activateOnServer,
  activeSession,
  completedReply,
  observeInstalledStream,
  openChat,
  readInstalledStream,
} from "./session.mjs";

const headers = { "X-Keiko-CSRF": "1" };

function shipmentReference() {
  return "SHIP" + randomBytes(6).toString("hex").toUpperCase();
}

function source(projectPath, label, supplement = "", fact = shipmentReference()) {
  const file = label + ".ts";
  const body = "export const shipmentReference = " + JSON.stringify(fact) + ";";
  writeFileSync(join(projectPath, file), body + "\n" + supplement, { flag: "wx" });
  return {
    file,
    fact,
    title: "Evidence " + label,
    question: "What exact value does shipmentReference have in " + file + "? Cite the file.",
  };
}

export async function connected(chat, projectPath, file) {
  const response = await chat.page.request.patch("/api/chats", {
    headers,
    params: { id: chat.chat.id },
    data: {
      connectedScopes: [
        { kind: "files", root: projectPath, relativePaths: [file], connectedAtMs: Date.now() },
      ],
    },
  });
  check(response.ok(), "grounding-evidence-bind");
  await chat.page.reload();
  await expect(chat.region.getByLabel("Grounding mode")).toContainText("Live Files context");
}

async function answer(session, label) {
  const fixture = source(session.projectPath, label);
  const chat = await openChat(session, fixture.title);
  return withCaseCleanup(readGroundedAnswer(session, chat, fixture), () => chat.page.close());
}

async function readGroundedAnswer(session, chat, fixture) {
  await connected(chat, session.projectPath, fixture.file);
  await chat.composer.fill(fixture.question);
  const [response] = await Promise.all([
    waitForChatTurn(chat.page, (request) => request.url().endsWith("/api/chats/messages/grounded")),
    chat.send.click(),
  ]);
  check(response.ok(), "grounding-evidence-reply");
  const result = await response.json();
  check(
    typeof result.evidenceRunId === "string" &&
      result.evidenceRunId.startsWith("grounded-") &&
      result.citations.some(({ scopePath }) => scopePath === fixture.file),
    "grounding-evidence-reference",
  );
  const { userMessageId, assistantMessageId } = result;
  check(
    typeof userMessageId === "string" &&
      typeof assistantMessageId === "string" &&
      userMessageId !== assistantMessageId,
    "grounding-evidence-message-reference",
  );
  await completedReply(chat, 1, fixture.fact);
  return {
    ...fixture,
    chatId: chat.chat.id,
    runId: result.evidenceRunId,
    citations: result.citations.length,
    userMessageId,
    assistantMessageId,
  };
}

function assertBodyFree(body, row) {
  check(!body.includes(row.fact) && !body.includes(row.question), "grounding-evidence-content");
}

export function retainedEvidence(store, row) {
  const body = store.get(row.runId);
  const manifest = loadEvidence(store, row.runId);
  check(body && manifest, "grounding-evidence-missing");
  check(
    manifest.run.taskType === "connected-context" &&
      manifest.connectedContext?.summary.citationCount === row.citations &&
      manifest.connectedContext.modelRequest.excerptContentPersisted === false,
    "grounding-evidence-shape",
  );
  assertBodyFree(body, row);
  return body;
}

async function readMessages({ page, projectPath }, row) {
  return page.request.get("/api/chats/messages", { params: { chatId: row.chatId, projectPath } });
}

async function assertChatPresent(session, row) {
  const response = await readMessages(session, row);
  check(response.ok(), "grounding-evidence-history");
  const { messages } = await response.json();
  const [user, assistant] = messages;
  check(
    messages.length === 2 &&
      user.id === row.userMessageId &&
      user.content === row.question &&
      assistant.id === row.assistantMessageId &&
      assistant.role === "assistant" &&
      assistant.content.includes(row.fact) &&
      assistant.groundedAnswer?.evidenceRunId === row.runId &&
      assistant.groundedAnswer.citations.some(({ scopePath }) => scopePath === row.file),
    "grounding-evidence-history",
  );
}

function storedIds(stateDir, row) {
  const db = new DatabaseSync(join(stateDir, "ui", "keiko-ui.db"), { readOnly: true });
  try {
    return db
      .prepare("SELECT id FROM chat_messages WHERE chat_id = ? ORDER BY id")
      .all(row.chatId)
      .map(({ id }) => id);
  } finally {
    db.close();
  }
}

export async function rejectCascade(store, removed, survivor, expected) {
  const body = retainedEvidence(store, removed);
  await mustReject("grounding-evidence-content", () =>
    assertBodyFree(body + removed.fact, removed),
  );
  store.delete(removed.runId);
  await mustReject("grounding-evidence-missing", () => retainedEvidence(store, removed));
  check(retainedEvidence(store, survivor) === expected, "grounding-evidence-control-peer");
}

function messageIds(row) {
  return [row.userMessageId, row.assistantMessageId].sort();
}

const ordinaryCopyText = "The ordinary entry [1] stays in this answer.";

function copyTexts({ fact, file }) {
  return {
    raw: `The shipment reference is ${fact} [1]. Keep index [991]. See [${file}:1].`,
    expected: `The shipment reference is ${fact}. Keep index [991]. See ${file}:1.`,
  };
}

function assertFileCitation(message, file, code) {
  const citations = message.groundedAnswer?.citations;
  check(
    citations?.length === 1 &&
      citations[0]?.scopePath === file &&
      citations[0].lineRange?.startLine === 1 &&
      citations[0].lineRange?.endLine === 1,
    code,
    {
      cause: new Error(
        `Observed citation geometry ${JSON.stringify(citationGeometry(citations, file))}`,
      ),
    },
  );
}

function citationGeometry(citations, file) {
  const entries = Array.isArray(citations) ? citations : [];
  return {
    count: entries.length,
    first: entries.slice(0, 8).map((citation) => {
      const scopePath = citation?.scopePath;
      const lineRange = citation?.lineRange;
      return {
        expectedPath: scopePath === file,
        sameLeaf: typeof scopePath === "string" && win32.basename(scopePath) === file,
        absolute:
          typeof scopePath === "string" &&
          (posix.isAbsolute(scopePath) || win32.isAbsolute(scopePath)),
        startLine: Number.isSafeInteger(lineRange?.startLine) ? lineRange.startLine : undefined,
        endLine: Number.isSafeInteger(lineRange?.endLine) ? lineRange.endLine : undefined,
      };
    }),
  };
}

async function rejectMissingFileCitation(message, file, code) {
  await mustReject(code, () =>
    assertFileCitation(
      { ...message, groundedAnswer: { ...message.groundedAnswer, citations: [] } },
      file,
      code,
    ),
  );
}

async function copyFixtureInput(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    check(bytes <= 2097152, "answer-copy-fixture-input");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function copyProvider() {
  let sample;
  return {
    arm: (fixture) => {
      sample = fixture;
    },
    intercept(request, response) {
      if (!sample) return false;
      void copyFixtureInput(request)
        .then((input) => {
          const { raw, evidenceMarker } = sample;
          check(input.includes(evidenceMarker), "answer-copy-provider-fixture-missing");
          sendFixtureChatAnswer(response, JSON.parse(input), raw);
        })
        .catch(() => {
          if (response.headersSent) response.destroy();
          else response.writeHead(400).end();
        });
      return true;
    },
  };
}

function copyButton(chat) {
  return chat.region
    .locator('[data-role="assistant"]')
    .getByRole("button", { name: "Copy answer", exact: true });
}

async function clipboardFrom(page) {
  return page.evaluate(() => globalThis.navigator.clipboard.readText());
}

export function assertAnswerCopy(row, { outcome, grounded, removed, kept, material }) {
  check(row?.op === "client.answer.copied" && row.correlationId, "answer-copy-identity");
  const observed = [row.outcome, row.grounded, row.strippedGroupCount, row.keptGroupCount];
  check(isDeepStrictEqual(observed, [outcome, grounded, removed, kept]), "answer-copy-counts");
  check(row.loss === "none" && row.completeness === "complete", "answer-copy-incomplete");
  check(row.level === (outcome === "copied" ? "info" : "warn"), "answer-copy-level");
  check(
    outcome !== "failed" || (row.errorKind === "unavailable" && row.frames?.length > 0),
    "answer-copy-error-evidence",
  );
  check(material.length > 0 && !JSON.stringify(row).includes(material), "answer-copy-log-content");
}

async function observeAnswerCopy(stateDir, chat, feedback, sample) {
  const [diagnostic] = await Promise.all([
    chat.page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/diagnostics/client") &&
        response.request().method() === "POST" &&
        response.request().postDataJSON()?.answerCopy?.outcome === sample.outcome,
    ),
    expect(feedback).toBeVisible(),
    copyButton(chat).click(),
  ]);
  const request = diagnostic.request().postDataJSON();
  const correlation =
    request.correlationId ?? (await diagnostic.headerValue("X-Keiko-Correlation-Id"));
  check(
    diagnostic.status() === 204 && /^[\w:.-]{8,128}$/u.test(correlation ?? ""),
    "answer-copy-diagnostic-request",
  );
  let rows;
  await expect
    .poll(() => {
      rows = logRows(stateDir).filter(
        ({ op, correlationId }) => op === "client.answer.copied" && correlationId === correlation,
      );
      return rows.length;
    })
    .toBe(1);
  const [observed] = rows;
  assertAnswerCopy(observed, sample);
  await mustReject("answer-copy-log-content", () =>
    assertAnswerCopy({ ...observed, body: sample.material }, sample),
  );
  await mustReject("answer-copy-counts", () =>
    assertAnswerCopy({ ...observed, strippedGroupCount: sample.removed + 1 }, sample),
  );
}

export async function copyDisplayedAnswer(session, chat, sample) {
  await chat.page.bringToFront();
  const status = chat.region.getByRole("status").filter({ hasText: answerCopied });
  await observeAnswerCopy(session.stateDir, chat, status, { ...sample, outcome: "copied" });
  check((await clipboardFrom(chat.page)) === sample.expected, "answer-copy-text");
}

async function denyClipboardWrite(page, cdp, origin, fixture) {
  check(
    (await page.evaluate(() => globalThis.location.origin)) === origin,
    "answer-copy-browser-origin",
  );
  const {
    targetInfo: { browserContextId },
  } = await cdp.send("Target.getTargetInfo");
  check(browserContextId, "answer-copy-browser-context");
  fixture.browserContextId = browserContextId;
  // Chromium grants sanitized writes and clipboard read/write separately.
  for (const allowWithoutSanitization of [false, true]) {
    await cdp.send("Browser.setPermission", {
      browserContextId,
      origin,
      permission: { name: "clipboard-write", allowWithoutSanitization },
      setting: "denied",
    });
  }
}

async function resetClipboardWrite(cdp, { browserContextId }) {
  if (browserContextId) await cdp.send("Browser.resetPermissions", { browserContextId });
}

export async function withClipboardWriteDenied(page, origin, action) {
  const context = page.context();
  const cdp = await context.newCDPSession(page);
  const fixture = {};
  // Detaching this session immediately clears its permission overrides.
  return withCaseCleanup(denyClipboardWrite(page, cdp, origin, fixture).then(action), () =>
    withCaseCleanup(
      withCaseCleanup(resetClipboardWrite(cdp, fixture), () => cdp.detach()),
      () => context.grantPermissions(["clipboard-read", "clipboard-write"], { origin }),
    ),
  );
}

async function assertClipboardPermissionDenied(page, baseline) {
  const observed = await page.evaluate(async (value) => {
    const permission = await globalThis.navigator.permissions.query({ name: "clipboard-write" });
    try {
      await globalThis.navigator.clipboard.writeText(value);
      return { permission: permission.state, write: "completed" };
    } catch (error) {
      return {
        permission: permission.state,
        write: error instanceof globalThis.DOMException ? error.name : "unknown",
      };
    }
  }, baseline);
  check(
    observed.permission === "denied" && observed.write === "NotAllowedError",
    "answer-copy-permission-not-denied",
  );
}

async function observeClipboardRefusal(session, chat, sample, legacy, baseline) {
  await assertClipboardPermissionDenied(chat.page, baseline);
  const feedback = chat.region.getByRole("status").filter({ hasText: answerNotCopied });
  await observeAnswerCopy(session.stateDir, chat, feedback, { ...sample, outcome: "failed" });
  check(
    (await legacy.evaluate((counter) => counter.attempts())) === 1,
    "answer-copy-legacy-fallback",
  );
}

async function restoreClipboardFixture(legacy) {
  await withCaseCleanup(
    legacy.evaluate((counter) => counter.restore()),
    () => legacy.dispose(),
  );
}

export async function verifyClipboardFailure(session, chat, sample) {
  const { page } = chat;
  await page.bringToFront();
  const baseline = "Clipboard contents from a separate lab action.";
  await page.evaluate((value) => globalThis.navigator.clipboard.writeText(value), baseline);
  check((await clipboardFrom(page)) === baseline, "answer-copy-baseline");
  const legacy = await page.evaluateHandle(() => {
    const original = globalThis.document.execCommand;
    let attempts = 0;
    globalThis.document.execCommand = (command, ...args) => {
      if (command !== "copy") return original.call(globalThis.document, command, ...args);
      attempts++;
      return false;
    };
    return {
      attempts: () => attempts,
      restore: () => {
        globalThis.document.execCommand = original;
      },
    };
  });
  await withCaseCleanup(
    withClipboardWriteDenied(page, session.baseURL, () =>
      observeClipboardRefusal(session, chat, sample, legacy, baseline),
    ),
    () => restoreClipboardFixture(legacy),
  );
  check((await clipboardFrom(page)) === baseline, "answer-copy-failure-clobbered-clipboard");
  await copyDisplayedAnswer(session, chat, sample);
}

async function submitCopyTurn(chat, path, prompt, raw, witness) {
  await chat.composer.fill(prompt);
  const [response] = await Promise.all([
    waitForChatTurn(chat.page, (request) => request.url().endsWith(path)),
    chat.send.click(),
  ]);
  check(response.ok(), "answer-copy-turn-response");
  const messages = await completedReply(chat, 1, witness);
  check(messages.length === 2 && messages[1].content === raw, "answer-copy-turn-content");
  return messages[1];
}

async function ordinaryClipboard(session, mock) {
  const ordinaryPrompt = "Run the ordinary clipboard fixture.";
  const chat = await openChat(session, "Ordinary clipboard fixture");
  return withCaseCleanup(copyOrdinaryReply(session, chat, mock, ordinaryPrompt), () =>
    chat.page.close(),
  );
}

async function copyOrdinaryReply(session, chat, mock, ordinaryPrompt) {
  mock.arm({ evidenceMarker: ordinaryPrompt, raw: ordinaryCopyText });
  const stored = await submitCopyTurn(
    chat,
    "/api/desktop/chat/stream",
    ordinaryPrompt,
    ordinaryCopyText,
    "The ordinary entry",
  );
  check(stored.groundedAnswer === undefined, "answer-copy-ordinary-falsely-grounded");
  await copyDisplayedAnswer(session, chat, {
    expected: ordinaryCopyText,
    grounded: false,
    removed: 0,
    kept: 1,
    material: ordinaryCopyText,
  });
}

async function groundedClipboard(session, mock) {
  const fixture = source(session.projectPath, "copied-answer-source");
  const { raw, expected } = copyTexts(fixture);
  const chat = await openChat(session, fixture.title);
  return withCaseCleanup(copyGroundedReply(session, chat, mock, fixture, { raw, expected }), () =>
    chat.page.close(),
  );
}

async function copyGroundedReply(session, chat, mock, fixture, { raw, expected }) {
  await connected(chat, session.projectPath, fixture.file);
  mock.arm({ evidenceMarker: fixture.fact, raw });
  const stored = await submitCopyTurn(
    chat,
    "/api/chats/messages/grounded",
    fixture.question,
    raw,
    fixture.fact,
  );
  assertFileCitation(stored, fixture.file, "answer-copy-grounded-source");
  await rejectMissingFileCitation(stored, fixture.file, "answer-copy-grounded-source");
  const sample = { expected, grounded: true, removed: 1, kept: 1, material: fixture.fact };
  await copyDisplayedAnswer(session, chat, sample);
  await verifyClipboardFailure(session, chat, sample);
}

async function prepareGroundedSession(
  options,
  provider,
  { name = "Clipboard lab", errorCode = "answer-copy-project", mode, activateChat = activate } = {},
) {
  const projectPath = join(options.root, "project");
  mkdirSync(projectPath, { mode });
  const stateDir = join(options.root, "state");
  const desktop = await startInstalledDesktop({
    ...options,
    stateDir,
    configPath: provider.configPath,
  });
  try {
    await desktop.page.goto("/");
    await assertTheme(desktop.page, options.theme);
    await activateChat(desktop.page, provider.modelId, options.artifact.productVersion);
    const reply = await desktop.page.request.post("/api/projects", {
      headers,
      data: { path: projectPath, name },
    });
    check(reply.ok(), errorCode);
    return { ...desktop, projectPath, stateDir, theme: options.theme, modelId: provider.modelId };
  } catch (error) {
    return withCaseCleanup(Promise.reject(error), desktop.stop);
  }
}

export async function answerClipboard(options) {
  const mock = copyProvider();
  const provider = await mockBarrier(options.root, mock.intercept);
  await withCaseCleanup(checkClipboardSession(options, provider, mock), () => provider.stop());
  return { status: "passed", negativeControl: "passed" };
}

async function checkClipboardSession(options, provider, mock) {
  const session = await prepareGroundedSession(options, provider);
  return withCaseCleanup(checkClipboardAnswers(session, mock), () => session.stop());
}

async function checkClipboardAnswers(session, mock) {
  await session.context.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: session.baseURL,
  });
  await ordinaryClipboard(session, mock);
  await groundedClipboard(session, mock);
}

const speechPreparationOperation = "client.answer.speech-prepared";
const speechDispatchOperation = "speech.tts.request.dispatch";
const speechCompletionOperation = "speech.tts.request.completed";

function assertSpeechCorrelation({ row, dispatch, completion, diagnosticId, requestId }) {
  check(
    row?.op === speechPreparationOperation &&
      /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(requestId ?? "") &&
      [row.correlationId, dispatch?.correlationId, completion?.correlationId, diagnosticId].every(
        (id) => id === requestId,
      ) &&
      completion.outcome === "succeeded",
    "speech-preparation-correlation",
  );
}

export function assertSpeechPreparation(proof, expected) {
  assertSpeechCorrelation(proof);
  const { row, dispatch, completion, log, requestText, providerText } = proof;
  check(
    row.grounded === expected.grounded &&
      row.strippedGroupCount === expected.removed &&
      row.keptGroupCount === expected.kept &&
      row.loss === "none" &&
      row.completeness === "complete" &&
      row.level === "info",
    "speech-preparation-counts",
  );
  check(
    requestText === expected.requestText && providerText === expected.providerText,
    "speech-preparation-sent-text",
  );
  const logged = JSON.stringify([row, dispatch, completion, ...log]);
  check(
    expected.privateMarkers.every((marker) => !logged.includes(marker)),
    "speech-preparation-log-content",
  );
}

export async function rejectSpeechPreparationMutations(proof, expected) {
  await mustReject("speech-preparation-correlation", () =>
    assertSpeechPreparation({ ...proof, diagnosticId: undefined }, expected),
  );
  await mustReject("speech-preparation-counts", () =>
    assertSpeechPreparation(
      { ...proof, row: { ...proof.row, strippedGroupCount: expected.removed + 1 } },
      expected,
    ),
  );
  await mustReject("speech-preparation-sent-text", () =>
    assertSpeechPreparation({ ...proof, providerText: expected.providerText + " [1]" }, expected),
  );
  await mustReject("speech-preparation-sent-text", () =>
    assertSpeechPreparation({ ...proof, requestText: expected.requestText + " [1]" }, expected),
  );
  await mustReject("speech-preparation-log-content", () =>
    assertSpeechPreparation(
      { ...proof, log: [...proof.log, { input: expected.privateMarkers[0] }] },
      expected,
    ),
  );
}

function postedTo(response, baseURL, route) {
  return response.request().method() === "POST" && response.url() === new URL(route, baseURL).href;
}

async function finishBatchSpeech(chat, toggle) {
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  const finish = chat.region.getByRole("button", { name: "Finish speaking", exact: true });
  await expect(finish).toBeVisible();
  await expect
    .poll(() => chat.page.evaluate(() => globalThis.__keikoLabDictation.last?.nativeWebm))
    .toBe(true);
  await finish.click();
}

function assertSpeechStream(body, expected) {
  check(body.equals(expected), "speech-preparation-stream-completion");
}

async function observeSpeechRequest(session, chat, audio) {
  const toggle = chat.region.getByRole("switch", { name: "Voice dialogue mode", exact: true });
  await expect(toggle).toBeVisible();
  const [speech, diagnostic] = await Promise.all([
    chat.page.waitForResponse((response) =>
      postedTo(response, session.baseURL, "/api/voice/speak/stream"),
    ),
    chat.page.waitForResponse(
      (response) =>
        postedTo(response, session.baseURL, "/api/diagnostics/client") &&
        response.request().postDataJSON()?.answerSpeech !== undefined,
    ),
    finishBatchSpeech(chat, toggle),
  ]);
  check(speech.status() === 200 && diagnostic.status() === 204, "speech-preparation-http");
  check(
    (await speech.finished()) === null &&
      (await speech.headerValue("content-type")) === "audio/pcm",
    "speech-preparation-stream-completion",
  );
  const body = await speech.body();
  assertSpeechStream(body, audio);
  await mustReject("speech-preparation-stream-completion", () =>
    assertSpeechStream(Buffer.alloc(body.length), audio),
  );
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  return {
    requestText: speech.request().postDataJSON()?.text,
    requestId: await speech.request().headerValue("X-Keiko-Correlation-Id"),
    diagnosticId: diagnostic.request().postDataJSON()?.correlationId,
  };
}

async function speechActivity(stateDir, requestId, previous) {
  let log;
  let matches;
  await expect
    .poll(() => {
      const rows = (log = logRows(stateDir));
      matches = rows.filter(({ correlationId }) => correlationId === requestId);
      const count = (operation) => matches.filter(({ op }) => op === operation).length;
      return [
        rows.filter(({ op }) => op === speechPreparationOperation).length,
        count(speechPreparationOperation),
        count(speechDispatchOperation),
        count(speechCompletionOperation),
      ];
    })
    .toEqual([previous + 1, 1, 1, 1]);
  const line = (operation) => matches.find(({ op }) => op === operation);
  return {
    log,
    row: line(speechPreparationOperation),
    dispatch: line(speechDispatchOperation),
    completion: line(speechCompletionOperation),
  };
}

function assertCanonicalSpeechTurn([user, assistant, extra], transcript, expected) {
  check(
    user?.content === transcript &&
      assistant?.content === expected.raw &&
      !extra &&
      (assistant.groundedAnswer !== undefined) === expected.grounded,
    "speech-preparation-canonical-turn",
  );
  if (expected.sourceFile)
    assertFileCitation(assistant, expected.sourceFile, "speech-preparation-grounding-source");
}

async function exerciseSpeechPreparation(session, chat, voice, expected) {
  const previous = voice.speech.length;
  const request = await observeSpeechRequest(session, chat, voice.audio);
  const messages = await completedReply(chat, 1, expected.witness);
  assertCanonicalSpeechTurn(messages, expected.transcript, expected);
  if (expected.sourceFile)
    await rejectMissingFileCitation(
      messages[1],
      expected.sourceFile,
      "speech-preparation-grounding-source",
    );
  const transcription = voice.transcriptions.at(-1);
  check(
    voice.transcriptions.length === previous + 1 &&
      voice.speech.length === previous + 1 &&
      transcription?.status === 200 &&
      transcription.bytes > 44 &&
      transcription.failure === undefined,
    "speech-preparation-provider-counts",
  );
  const proof = {
    ...request,
    ...(await speechActivity(session.stateDir, request.requestId, previous)),
    providerText: voice.speech.at(-1)?.input,
  };
  assertSpeechPreparation(proof, expected);
  await rejectSpeechPreparationMutations(proof, expected);
  const { grounded, strippedGroupCount, keptGroupCount } = proof.row;
  return { grounded, strippedGroupCount, keptGroupCount };
}

async function spokenAnswer(session, mock, voice, grounded) {
  const fixture = grounded ? source(session.projectPath, "spoken-answer-source") : undefined;
  const chat = await openChat(session, fixture?.title ?? "Ordinary spoken answer");
  return withCaseCleanup(prepareSpokenTurn(session, chat, voice, mock, fixture), () =>
    chat.page.close(),
  );
}

function spokenFixture(fixture, transcript) {
  if (fixture) {
    const tail = `Keep indices [991, 992]. See [${fixture.file}:1].`;
    const requestText = `The shipment reference is ${fixture.fact}. ${tail}`;
    return {
      raw: `The shipment reference is ${fixture.fact} [1]. ${tail}`,
      requestText,
      providerText: requestText,
      grounded: true,
      removed: 1,
      kept: 1,
      witness: fixture.fact,
      sourceFile: fixture.file,
      transcript,
      privateMarkers: [fixture.fact, transcript],
    };
  }
  const raw = "The ordinary entry [1] lists values [7, 8].";
  return {
    raw,
    requestText: raw,
    providerText: "The ordinary entry lists values [7, 8].",
    grounded: false,
    removed: 0,
    kept: 2,
    witness: "The ordinary entry",
    transcript,
    privateMarkers: ["The ordinary entry", transcript],
  };
}

async function prepareSpokenTurn(session, chat, voice, mock, fixture) {
  if (fixture) await connected(chat, session.projectPath, fixture.file);
  const transcript = fixture?.question ?? voice.ordinaryTranscript;
  const expected = spokenFixture(fixture, transcript);
  voice.setTranscript(transcript);
  mock.arm({ evidenceMarker: fixture?.fact ?? transcript, raw: expected.raw });
  return exerciseSpeechPreparation(session, chat, voice, expected);
}

async function qualifyVoiceAnswers(session, mock, voice) {
  await voice.microphone(session.context, session.baseURL);
  return [
    await spokenAnswer(session, mock, voice, false),
    await spokenAnswer(session, mock, voice, true),
  ];
}

async function runSpeechDesktop(options, provider, mock, voice) {
  // Only Chat activation is fixture setup. The microphone, turn and speech use the installed UI.
  const session = await prepareGroundedSession(
    { ...options, env: voice.env },
    {
      ...provider,
      configPath: voice.path,
    },
    { activateChat: activateOnServer },
  );
  return withCaseCleanup(qualifyVoiceAnswers(session, mock, voice), session.stop);
}

async function prepareSpeechSession(options, provider, mock) {
  const voice = await speechPreparationFixture(options.root, provider.configPath);
  return withCaseCleanup(runSpeechDesktop(options, provider, mock, voice), voice.stop);
}

export async function speechPreparation(options) {
  const mock = copyProvider();
  const provider = await mockBarrier(options.root, mock.intercept);
  const speechPreparation = await withCaseCleanup(
    prepareSpeechSession(options, provider, mock),
    provider.stop,
  );
  return { status: "passed", negativeControl: "passed", speechPreparation };
}

const bufferedVoicePath = "/api/desktop/chat";
const voiceReadinessCode = "CONVERSATION_MODEL_NOT_READY";
const voiceAdmissionAttempts = 3;
const voiceReadinessAnswer = "The original spoken turn was delivered once.";
const voiceTerminalNotice =
  "The spoken turn could not be completed. You can retry or continue in text.";

export async function observeBufferedVoice(page, baseURL, expected) {
  const release = Promise.withResolvers();
  const state = { samples: new Map(), foreignAttempts: 0, prematureAttempts: 0, allowance: 0 };
  const urlMatches = (url) => url.origin === baseURL && url.pathname === bufferedVoicePath;
  const matches = (request) => request.method() === "POST" && urlMatches(new URL(request.url()));
  const answered = (reply) => {
    const sample = state.samples.get(reply.request());
    if (sample) sample.reply = reply;
  };
  const routing = await trackFilesReadRoutes(page, urlMatches, async (route, settle, wait) => {
    const request = route.request();
    if (!matches(request)) return settle((held) => held.fallback());
    return routeBufferedVoice(state, expected, request, settle, wait, release.promise);
  });
  const stopAnswers = onChatTurnAnswer(page, { answered });
  return {
    original: () => state.original,
    attempts: () => state.samples.size,
    foreignAttempts: () => state.foreignAttempts,
    prematureAttempts: () => state.prematureAttempts,
    samples: () => [...state.samples.values()],
    assertClean: () => assertVoiceTransportClean(state),
    release(deactivate) {
      assertVoiceTransportClean(state);
      check(state.original && state.allowance === 0, "voice-readiness-original-binding");
      state.allowance = deactivate ? voiceAdmissionAttempts : 1;
      release.resolve();
    },
    watchRecovery(witness) {
      assertVoiceTransportClean(state);
      check(state.samples.size === voiceAdmissionAttempts, "voice-readiness-attempt-bound");
      state.recoveryWitness = witness;
    },
    matches,
    async close() {
      try {
        await routing.dispose();
        assertVoiceTransportClean(state);
      } finally {
        stopAnswers();
      }
    },
  };
}

function assertVoiceTransportClean({ foreignAttempts, prematureAttempts }) {
  check(foreignAttempts === 0, "voice-readiness-foreign-attempt");
  check(prematureAttempts === 0, "voice-readiness-premature-attempt");
}

function voiceRequestMatches(request, expected, original) {
  try {
    const binding = bufferedVoiceBinding(request);
    if (original !== undefined) return isDeepStrictEqual(binding, bufferedVoiceBinding(original));
    const { clientTurnId, ...target } = binding;
    return (
      typeof clientTurnId === "string" &&
      clientTurnId.length > 0 &&
      isGroundingScopeIdentity(target.expectedGroundingScopeIdentity) &&
      isDeepStrictEqual(target, expected)
    );
  } catch {
    return false;
  }
}

function lastVoiceAttemptRefused(previous) {
  const correlation = previous?.request.headers()["x-keiko-correlation-id"];
  return (
    Boolean(correlation) &&
    previous.reply?.status() === 400 &&
    previous.reply.headers()["x-keiko-correlation-id"] === correlation
  );
}

async function observeVoiceRecoveryRequest(state, wait) {
  if (
    !state.recoveryWitness ||
    state.samples.size !== voiceAdmissionAttempts ||
    !lastVoiceAttemptRefused(state.previous)
  )
    return false;
  // Consume the witness before awaiting the browser, so another POST cannot share it.
  const witness = state.recoveryWitness;
  state.recoveryWitness = undefined;
  let ordered = false;
  const observed = witness().then((result) => {
    ordered = result === true;
  });
  return (await wait(observed)) && ordered;
}

async function routeBufferedVoice(state, expected, request, settle, wait, release) {
  if (!voiceRequestMatches(request, expected, state.original)) {
    state.foreignAttempts++;
    return settle((held) => held.abort());
  }
  const initial = state.original === undefined;
  if (initial) {
    state.original = request;
    if (!(await wait(release))) return;
    assertVoiceTransportClean(state);
  } else if (state.samples.size >= state.allowance || !lastVoiceAttemptRefused(state.previous)) {
    if (!(await observeVoiceRecoveryRequest(state, wait))) {
      state.prematureAttempts++;
      return settle((held) => held.abort());
    }
    assertVoiceTransportClean(state);
  }
  const sample = { request };
  state.previous = sample;
  state.samples.set(request, sample);
  await settle((held) => held.continue());
}

async function openVoiceReadinessSettings(session, page) {
  await session.pair(page);
  await page.goto("/");
  const toggle = page.getByRole("button", { name: "Settings", exact: true });
  await expect(page.locator("main.workspace")).toBeVisible();
  if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
  const settings = page.getByRole("region", { name: /^Settings/u });
  await expect(settings.getByTestId("model-status-" + session.modelId)).toHaveText(/^Active/u);
  return settings;
}

export function assertVoiceDeactivation(status, body, modelId) {
  check(
    status === 200 && body.modelId === modelId && body.outcome === "deactivated",
    "voice-readiness-deactivation",
  );
}

async function deactivateVoiceModel({ settings, session }) {
  const page = settings.page();
  const { modelId } = session;
  await settings.getByTestId("model-menu-" + modelId).click();
  const [response] = await Promise.all([
    page.waitForResponse((reply) =>
      postedTo(reply, session.baseURL, "/api/gateway/readiness/deactivation"),
    ),
    page.getByRole("menuitem", { name: /^Deactivate/u }).click(),
  ]);
  assertVoiceDeactivation(response.status(), await response.json(), modelId);
  await expect(settings.getByTestId("model-status-" + modelId)).toHaveText(/^Not active/u);
}

function bufferedVoiceBinding(request) {
  const { content, chatId, modelId, projectPath, clientTurnId, expectedGroundingScopeIdentity } =
    request.postDataJSON();
  return { content, chatId, modelId, projectPath, clientTurnId, expectedGroundingScopeIdentity };
}

async function settledVoiceAttempt(request) {
  try {
    return await answerToChatTurn(request);
  } catch (cause) {
    return check(false, "voice-readiness-unsettled-attempt", { cause });
  }
}

async function bufferedVoiceReply(response) {
  const correlation = response.request().headers()["x-keiko-correlation-id"];
  const body = await response.json();
  return {
    status: response.status(),
    code: body.error?.code === voiceReadinessCode ? voiceReadinessCode : undefined,
    correlated:
      Boolean(correlation) && response.headers()["x-keiko-correlation-id"] === correlation,
  };
}

export function assertVoiceReadinessResponse({ status, code, correlated }) {
  check(
    status === 400 && code === voiceReadinessCode && correlated,
    "voice-readiness-refusal-http",
  );
}

function assertRecordedVoiceTurn({ transcriptions }) {
  const [record, second] = transcriptions;
  check(
    record?.status === 200 && record.bytes > 44 && record.failure === undefined && !second,
    "voice-readiness-recording",
  );
}

async function releaseRecordedVoiceTurn(trial, deactivate) {
  const { chat, voice, wire, evidence, toggle } = trial;
  evidence.stage = "recording";
  check((await chat.messages()).length === 0, "voice-readiness-initial-history");
  await chat.page.bringToFront();
  await finishBatchSpeech(chat, toggle);
  await expect.poll(() => Boolean(wire.original()) || wire.foreignAttempts() > 0).toBe(true);
  wire.assertClean();
  const request = wire.original();
  const original = bufferedVoiceBinding(request);
  assertRecordedVoiceTurn(voice);
  check((await chat.messages()).length === 0, "voice-readiness-forwarded-early");
  if (deactivate) {
    evidence.stage = "deactivation";
    await deactivateVoiceModel(trial);
  }
  evidence.stage = deactivate ? "refusal" : "healthy-delivery";
  const [response] = await Promise.all([
    waitForChatTurn(chat.page, (sent) => sent === request),
    Promise.resolve().then(() => wire.release(deactivate)),
  ]);
  const first = await bufferedVoiceReply(response);
  evidence.first = first;
  const reference = canonicalDesktopChatTurnReferenceSeed(original.chatId, original.clientTurnId);
  return {
    ...trial,
    original,
    first,
    turnRef: createHash("sha256").update(reference).digest("hex"),
  };
}

function voiceOutboxControls(chat) {
  return {
    retry: chat.region.getByRole("button", {
      name: "Retry spoken turn",
      exact: true,
      includeHidden: true,
    }),
    discard: chat.region.getByRole("button", {
      name: "Discard spoken turn",
      exact: true,
      includeHidden: true,
    }),
    terminal: chat.region.getByRole("alert").filter({ hasText: voiceTerminalNotice }),
  };
}

function chatUserTranscript(chat, text) {
  return chat.region.locator('[data-role="user"] .chat-msg-content').filter({ hasText: text });
}

async function observeRefusedVoiceDisposition({ chat, original, turnRef, evidence }, controls) {
  await expect
    .poll(async () => {
      evidence.terminalNotice = await controls.terminal.isVisible();
      evidence.retryOffered = (await controls.retry.count()) === 1;
      evidence.discardOffered = (await controls.discard.count()) === 1;
      return evidence.terminalNotice || (evidence.retryOffered && evidence.discardOffered);
    })
    .toBe(true);
  const saved = await chat.messages();
  const user = saved.find(
    ({ role, canonicalTurnRef }) => role === "user" && canonicalTurnRef === turnRef,
  );
  evidence.savedTranscript = user?.content === original.content;
  evidence.savedFailedTurn = user?.turnState === "failed";
  evidence.visibleTranscript = (await chatUserTranscript(chat, original.content).count()) === 1;
  evidence.terminalTranscriptVisible =
    evidence.terminalNotice &&
    (await controls.terminal.getByText(original.content, { exact: true }).isVisible());
}

async function readVoiceRefusalJournal(stateDir, evidence, correlations) {
  await expect
    .poll(() => {
      const rows = logRows(stateDir).filter(
        ({ correlationId, completeness, loss }) =>
          correlations.includes(correlationId) && completeness === "complete" && loss === "none",
      );
      evidence.readinessRefusals = rows.filter(
        ({ op, status, reason, readinessObservation }) =>
          op === "chat.send.rejected" &&
          status === 400 &&
          reason === "readiness" &&
          readinessObservation === "unobserved",
      ).length;
      evidence.terminalJournal = rows.some(
        ({ op, voiceDialogueStage }) =>
          op === "client.diagnostic" && voiceDialogueStage === "delivery-failed",
      );
      return (
        evidence.readinessRefusals === correlations.length &&
        (!evidence.terminalNotice || evidence.terminalJournal)
      );
    })
    .toBe(true);
}

function assertNoRefusedVoiceProviderRequests({ provider, baseline, evidence }) {
  evidence.refusedProviderRequests = provider.state.count - baseline;
  check(evidence.refusedProviderRequests === 0, "voice-readiness-provider-dispatched");
}

async function verifyRefusedVoiceAttempts(trial, evidence) {
  const { wire, original, session } = trial;
  wire.assertClean();
  const rejected = wire.samples();
  const correlations = rejected.map(({ request }) => request.headers()["x-keiko-correlation-id"]);
  assertNoRefusedVoiceProviderRequests(trial);
  evidence.refusals = await Promise.all(
    rejected.map(async ({ request }) => bufferedVoiceReply(await settledVoiceAttempt(request))),
  );
  for (const [index, refusal] of evidence.refusals.entries()) {
    assertVoiceReadinessResponse(refusal);
    check(
      isDeepStrictEqual(bufferedVoiceBinding(rejected[index].request), original),
      "voice-readiness-turn-changed",
    );
  }
  await readVoiceRefusalJournal(session.stateDir, evidence, correlations);
}

export function assertVoiceReadinessSuspension(evidence) {
  check(!evidence.terminalNotice, "voice-readiness-terminal-before-suspension");
  check(
    evidence.refusalAttempts === voiceAdmissionAttempts &&
      evidence.readinessRefusals === voiceAdmissionAttempts,
    "voice-readiness-attempt-bound",
  );
  check(evidence.retryOffered && evidence.discardOffered, "voice-readiness-recovery-missing");
}

async function requireSuspendedVoiceQuiet({ chat, wire }) {
  try {
    // Observe two of the shipped 1.5-second reconciliation intervals once delivery is suspended.
    await chat.page.waitForRequest(wire.matches, { timeout: 3000 });
  } catch (error) {
    if (error?.name === "TimeoutError") return;
    throw error;
  }
  check(false, "voice-readiness-attempt-after-suspension");
}

function assertVoiceCompletion(messages, { original, turnRef }) {
  const [user, assistant, duplicate] = messages;
  check(
    !duplicate &&
      user?.role === "user" &&
      user.content === original.content &&
      user.canonicalTurnRef === turnRef &&
      assistant?.role === "assistant" &&
      assistant.canonicalTurnRef === turnRef &&
      assistant.content === voiceReadinessAnswer,
    "voice-readiness-canonical-completion",
  );
}

export function observeVoiceRetryInBrowser({ endpoint, refusedAttempts }) {
  const key = Symbol.for("keiko.release-lab.voice-retry-order");
  const order = [];
  const nativeFetch = globalThis.fetch;
  let retryButton;
  const record = (event) => {
    if (order.length < refusedAttempts + 3) order.push(event);
  };
  const clicked = (event) => {
    if (event.isTrusted && event.currentTarget === retryButton) record("retry-clicked");
  };
  const observedFetch = (input, init) => {
    const request = input instanceof globalThis.Request ? input : { url: input };
    const method = init?.method ?? request.method;
    if (
      typeof method === "string" &&
      method.toUpperCase() === "POST" &&
      URL.canParse(request.url, globalThis.location.href) &&
      new URL(request.url, globalThis.location.href).href === endpoint
    )
      record("buffered-fetch");
    return nativeFetch.call(globalThis, input, init);
  };
  globalThis.fetch = observedFetch;
  globalThis[key] = {
    watch(button) {
      if (retryButton !== undefined) return false;
      retryButton = button;
      button.addEventListener("click", clicked, true);
      return true;
    },
    ordered: () =>
      order.length === refusedAttempts + 2 &&
      order.slice(0, refusedAttempts).every((event) => event === "buffered-fetch") &&
      order[refusedAttempts] === "retry-clicked" &&
      order[refusedAttempts + 1] === "buffered-fetch",
    close() {
      if (globalThis.fetch === observedFetch) globalThis.fetch = nativeFetch;
      retryButton?.removeEventListener("click", clicked, true);
      Reflect.deleteProperty(globalThis, key);
    },
  };
}

export function watchVoiceRetryButton(button) {
  return globalThis[Symbol.for("keiko.release-lab.voice-retry-order")]?.watch(button) === true;
}

export function voiceRetryFollowsTrustedClick() {
  return globalThis[Symbol.for("keiko.release-lab.voice-retry-order")]?.ordered() === true;
}

export function closeVoiceRetryObservation() {
  globalThis[Symbol.for("keiko.release-lab.voice-retry-order")]?.close();
}

async function clickObservedVoiceRetry({ chat, wire }, retry) {
  const page = chat.page;
  check(await retry.evaluate(watchVoiceRetryButton), "voice-readiness-retry-click");
  wire.watchRecovery(() => page.evaluate(voiceRetryFollowsTrustedClick));
  const [response] = await Promise.all([waitForChatTurn(page, wire.matches), retry.click()]);
  return response;
}

async function retrySuspendedVoiceTurn(trial, controls) {
  const { chat, session, provider, mock, wire, toggle, evidence } = trial;
  evidence.stage = "suspension";
  if ((await toggle.getAttribute("aria-checked")) === "true") await toggle.click();
  await expect(controls.retry).toBeVisible();
  await expect(controls.discard).toBeVisible();
  await expect.poll(() => chatUserTranscript(chat, trial.original.content).isVisible()).toBe(true);
  await requireSuspendedVoiceQuiet(trial);
  wire.assertClean();
  assertNoRefusedVoiceProviderRequests(trial);
  evidence.stage = "activation";
  mock.arm(undefined);
  await activate(trial.settings.page(), session.modelId, trial.artifact.productVersion);
  mock.arm({ evidenceMarker: trial.original.content, raw: voiceReadinessAnswer });
  const baseline = provider.state.count;
  await chat.page.bringToFront();
  wire.assertClean();
  evidence.stage = "recovery";
  const response = await clickObservedVoiceRetry(trial, controls.retry);
  const reply = await bufferedVoiceReply(response);
  evidence.recovery = reply;
  check(reply.status === 200 && reply.correlated, "voice-readiness-retry-refused");
  check(
    isDeepStrictEqual(bufferedVoiceBinding(response.request()), trial.original),
    "voice-readiness-turn-changed",
  );
  assertVoiceCompletion(await completedReply(chat, 1, voiceReadinessAnswer), trial);
  check(
    wire.attempts() === voiceAdmissionAttempts + 1 && provider.state.count === baseline + 1,
    "voice-readiness-recovery-duplicated",
  );
  await expect(controls.retry).toHaveCount(0);
  await expect(controls.discard).toHaveCount(0);
  await mustReject("voice-readiness-refusal-http", () => assertVoiceReadinessResponse(reply));
}

async function proveRefusedVoiceTurn(trial) {
  const held = await releaseRecordedVoiceTurn(trial, true);
  const controls = voiceOutboxControls(trial.chat);
  assertVoiceReadinessResponse(held.first);
  await observeRefusedVoiceDisposition(held, controls);
  trial.evidence.refusalAttempts = trial.wire.attempts();
  await verifyRefusedVoiceAttempts(held, trial.evidence);
  assertVoiceReadinessSuspension(trial.evidence);
  await retrySuspendedVoiceTurn(held, controls);
}

async function runRefusedVoiceTurn(trial) {
  const page = trial.chat.page;
  const endpoint = new URL(bufferedVoicePath, page.url()).href;
  // Capture the original and the automatic attempts in the same order as the manual click.
  await page.evaluate(observeVoiceRetryInBrowser, {
    endpoint,
    refusedAttempts: voiceAdmissionAttempts,
  });
  await withCaseCleanup(proveRefusedVoiceTurn(trial), () =>
    page.evaluate(closeVoiceRetryObservation),
  );
}

async function runHealthyVoiceTurn(trial) {
  const sent = await releaseRecordedVoiceTurn(trial, false);
  const { chat, wire, provider, baseline, evidence } = sent;
  check(sent.first.status === 200 && sent.first.correlated, "voice-readiness-control-unavailable");
  assertVoiceCompletion(await completedReply(chat, 1, voiceReadinessAnswer), sent);
  evidence.providerRequests = provider.state.count - baseline;
  check(
    wire.attempts() === 1 && evidence.providerRequests === 1,
    "voice-readiness-control-duplicated",
  );
  await mustReject("voice-readiness-refusal-http", () => assertVoiceReadinessResponse(sent.first));
}

async function recordVoiceTrial(trial) {
  const { session } = trial;
  const settingsContext = await browserContext(session.browser, session.baseURL, {
    theme: session.theme,
  });
  await withCaseCleanup(exerciseVoiceTrial(trial, settingsContext), () => settingsContext.close());
}

async function exerciseVoiceTrial(trial, settingsContext) {
  const { session, voice } = trial;
  const settings = await openVoiceReadinessSettings(session, await settingsContext.newPage());
  await voice.microphone(session.context, session.baseURL);
  const chat = await openChat(session, "Voice readiness lab");
  await withCaseCleanup(voiceTrialInChat({ ...trial, settings, chat }), () => chat.page.close());
}

function runVoiceTrial(trial) {
  if (trial.evidence.arm === "refused") return runRefusedVoiceTurn(trial);
  return runHealthyVoiceTurn(trial);
}

async function voiceTrialInChat(trial) {
  const { session, provider, voice, mock, evidence, chat } = trial;
  const wire = await observeBufferedVoice(chat.page, session.baseURL, {
    content: voice.ordinaryTranscript,
    chatId: chat.chat.id,
    modelId: session.modelId,
    projectPath: chat.chat.projectPath,
    expectedGroundingScopeIdentity: chat.chat.groundingScopeIdentity,
  });
  const toggle = chat.region.getByRole("switch", { name: "Voice dialogue mode", exact: true });
  mock.arm({ evidenceMarker: voice.ordinaryTranscript, raw: voiceReadinessAnswer });
  const baseline = provider.state.count;
  await withCaseCleanup(runVoiceTrial({ ...trial, toggle, wire, baseline }), async () => {
    try {
      await wire.close();
    } finally {
      evidence.attempts = wire.attempts();
      evidence.foreignAttempts = wire.foreignAttempts();
      evidence.prematureAttempts = wire.prematureAttempts();
    }
  });
}

async function installedVoiceTrial(options, trial) {
  const { provider, voice } = trial;
  const session = await prepareGroundedSession(
    { ...options, env: voice.env },
    {
      ...provider,
      configPath: voice.path,
    },
  );
  await withCaseCleanup(recordVoiceTrial({ ...trial, session }), session.stop);
}

async function prepareVoiceReadinessFixture(options, mock, provider, evidence) {
  const voice = await speechPreparationFixture(options.root, provider.configPath);
  await withCaseCleanup(
    installedVoiceTrial(options, { artifact: options.artifact, mock, provider, voice, evidence }),
    voice.stop,
  );
}

async function runVoiceTrialWithFixtures(options, arm, evidence) {
  const root = join(options.root, arm);
  mkdirSync(root, { mode: 0o700 });
  const mock = copyProvider();
  const provider = await mockBarrier(root, mock.intercept);
  await withCaseCleanup(
    prepareVoiceReadinessFixture({ ...options, root }, mock, provider, evidence),
    provider.stop,
  );
}

export async function observeVoiceReadinessRefusal(options, evidence) {
  await runVoiceTrialWithFixtures(options, "refused", evidence);
}

export async function rejectHealthyVoiceAdmission(options, evidence) {
  await runVoiceTrialWithFixtures(options, "healthy", evidence);
}

export async function installedVoiceReadinessRefusal(options) {
  const refusalEvidence = { arm: "refused", stage: "setup", attempts: 0 };
  const healthyEvidence = { arm: "healthy", stage: "setup", attempts: 0 };
  const [refused] = await Promise.allSettled([
    observeVoiceReadinessRefusal(options, refusalEvidence),
  ]);
  const [healthy] = await Promise.allSettled([
    rejectHealthyVoiceAdmission(options, healthyEvidence),
  ]);
  assertVoiceTrialOutcomes([
    { result: refused, evidence: refusalEvidence },
    { result: healthy, evidence: healthyEvidence },
  ]);
  return { status: "passed", negativeControl: "passed" };
}

const voiceTrialCodes = new Set([
  "voice-readiness-attempt-after-suspension",
  "voice-readiness-attempt-bound",
  "voice-readiness-canonical-completion",
  "voice-readiness-control-duplicated",
  "voice-readiness-control-unavailable",
  "voice-readiness-deactivation",
  "voice-readiness-foreign-attempt",
  "voice-readiness-forwarded-early",
  "voice-readiness-initial-history",
  "voice-readiness-original-binding",
  "voice-readiness-premature-attempt",
  "voice-readiness-provider-dispatched",
  "voice-readiness-recording",
  "voice-readiness-recovery-duplicated",
  "voice-readiness-recovery-missing",
  "voice-readiness-refusal-http",
  "voice-readiness-retry-click",
  "voice-readiness-retry-refused",
  "voice-readiness-terminal-before-suspension",
  "voice-readiness-turn-changed",
  "voice-readiness-unsettled-attempt",
]);

const voiceTrialStages = new Set([
  "setup",
  "recording",
  "deactivation",
  "refusal",
  "healthy-delivery",
  "suspension",
  "activation",
  "recovery",
]);

function safeVoiceReply(reply) {
  if (!Number.isInteger(reply?.status) || reply.status < 100 || reply.status > 599)
    return undefined;
  return {
    status: reply.status,
    code: reply.code === voiceReadinessCode ? voiceReadinessCode : undefined,
    correlated: reply.correlated === true,
  };
}

function projectVoiceTrial({ result, evidence }) {
  const rejected = result.status === "rejected";
  const code = rejected ? failureCode(result.reason) : undefined;
  return {
    arm: evidence.arm === "refused" ? "refused" : "healthy",
    stage: voiceTrialStages.has(evidence.stage) ? evidence.stage : "setup",
    status: rejected ? "rejected" : "fulfilled",
    code: rejected && !voiceTrialCodes.has(code) ? "voice-readiness-observation" : code,
    first: safeVoiceReply(evidence.first),
    recovery: safeVoiceReply(evidence.recovery),
    refusals: Array.isArray(evidence.refusals)
      ? evidence.refusals.slice(0, voiceAdmissionAttempts).map(safeVoiceReply)
      : undefined,
    ...projectVoiceObservations(evidence),
  };
}

function projectVoiceObservations(evidence) {
  const snapshot = {};
  for (const key of [
    "attempts",
    "foreignAttempts",
    "prematureAttempts",
    "refusalAttempts",
    "readinessRefusals",
    "refusedProviderRequests",
    "providerRequests",
  ]) {
    const count = evidence[key];
    if (Number.isSafeInteger(count) && count >= 0) snapshot[key] = count;
  }
  for (const key of [
    "terminalNotice",
    "terminalJournal",
    "retryOffered",
    "discardOffered",
    "savedTranscript",
    "savedFailedTurn",
    "visibleTranscript",
    "terminalTranscriptVisible",
  ]) {
    if (typeof evidence[key] === "boolean") snapshot[key] = evidence[key];
  }
  return snapshot;
}

function withoutVoiceDiagnosticStack(error) {
  Reflect.deleteProperty(error, "stack");
  return error;
}

export function assertVoiceTrialOutcomes(trials) {
  const outcomes = trials.map(projectVoiceTrial);
  const failed = outcomes.find(({ status }) => status === "rejected");
  if (!failed) return;
  const errors = outcomes.map((outcome) =>
    withoutVoiceDiagnosticStack(new Error(JSON.stringify(outcome))),
  );
  const cause = withoutVoiceDiagnosticStack(new AggregateError(errors, "Installed Voice trials"));
  try {
    check(false, failed.code, { cause });
  } catch (error) {
    throw withoutVoiceDiagnosticStack(error);
  }
}

function assertPurgedRows(removed, survivor, expected) {
  check(
    removed.length === 0 && isDeepStrictEqual(survivor, expected),
    "grounding-evidence-durable-purge",
  );
}

async function exercisePurge(session, store, stateDir) {
  const removed = await answer(session, "first");
  const survivor = await answer(session, "second");
  check(removed.runId !== survivor.runId, "grounding-evidence-shared-run");
  const before = [retainedEvidence(store, removed), retainedEvidence(store, survivor)];
  const removedIds = storedIds(stateDir, removed);
  const survivorIds = storedIds(stateDir, survivor);
  check(
    isDeepStrictEqual(removedIds, messageIds(removed)) &&
      isDeepStrictEqual(survivorIds, messageIds(survivor)),
    "grounding-evidence-store-fixture",
  );
  await purgeChat(session.page, removed.title, () => assertChatPresent(session, removed));
  check((await readMessages(session, removed)).status() === 404, "grounding-evidence-live-purge");
  await session.restart();
  check(
    (await readMessages(session, removed)).status() === 404,
    "grounding-evidence-purge-restart",
  );
  await assertChatPresent(session, survivor);
  assertPurgedRows(storedIds(stateDir, removed), storedIds(stateDir, survivor), survivorIds);
  await mustReject("grounding-evidence-durable-purge", () =>
    assertPurgedRows(removedIds, storedIds(stateDir, survivor), survivorIds),
  );
  check(
    retainedEvidence(store, removed) === before[0] &&
      retainedEvidence(store, survivor) === before[1],
    "grounding-evidence-changed",
  );
  await rejectCascade(store, removed, survivor, before[1]);
}

export async function evidenceAfterPurge(options) {
  const path = join(options.root, "evidence");
  mkdirSync(path, { mode: 0o700 });
  const store = createNodeEvidenceStore(path);
  const stateDir = join(options.root, "state");
  const proxy = await observedModel(options.configPath, options.root, options.modelCredentials);
  return withCaseCleanup(checkPurgeSession(options, proxy, { path, store, stateDir }), () =>
    proxy.stop(),
  );
}

async function checkPurgeSession(options, proxy, { path, store, stateDir }) {
  const env = () => ({ ...proxy.childEnvironment(), KEIKO_EVIDENCE_DIR: path });
  const session = await activeSession({ ...options, configPath: proxy.configPath, env });
  return withCaseCleanup(provePurge(session, store, stateDir), () => session.stop());
}

async function provePurge(session, store, stateDir) {
  await exercisePurge(session, store, stateDir);
  return { status: "passed", negativeControl: "passed", modelSha256: session.modelSha256 };
}

const OVERFLOW_CODE = "GATEWAY_CONTEXT_OVERFLOW";
const ATTEMPT_REFUSAL_CODE = "GATEWAY_ATTEMPT_ADMISSION_DENIED";
const OVERFLOW_WITNESS = "release-lab-provider-overflow-private-k4n8p";
const groundedNoticeRoute = "/api/chats/messages/grounded";
const streamedNoticeRoute = "/api/desktop/chat/stream";
const OVERFLOW_COPY = {
  en: {
    messageLabel: "Chat message",
    sendLabel: "Send message",
    title: "Request larger than the context window",
    explanation:
      "The request exceeds the model's context window. If the provider reports its window, Keiko adopts it.",
    action: "Shorten the message or choose a model with a larger context window.",
    refusalTitle: "Request attempt limit reached",
  },
  de: {
    messageLabel: "Chatnachricht",
    sendLabel: "Nachricht senden",
    title: "Anfrage größer als das Kontextfenster",
    explanation:
      "Die Anfrage überschreitet das Kontextfenster des Modells. Meldet der Anbieter sein Fenster, übernimmt Keiko es.",
    action: "Kürze die Nachricht oder wähle ein Modell mit größerem Kontextfenster.",
    refusalTitle: "Versuchsgrenze der Anfrage erreicht",
  },
};

function sendOverflow(response, mode, body) {
  const error = {
    code: "context_length_exceeded",
    type: "invalid_request_error",
    message: `The model context window was exceeded. ${OVERFLOW_WITNESS}`,
  };
  if (mode === "grounded-overflow") {
    response.writeHead(400, { "content-type": "application/json" });
    response.end(JSON.stringify({ error }));
    return;
  }
  check(body.stream === true, "request-notice-provider-stream");
  response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
  const started = {
    id: "chatcmpl-request-notice",
    object: "chat.completion.chunk",
    created: 0,
    model: body.model,
    choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
  };
  response.write(`data: ${JSON.stringify(started)}\n\n`);
  response.end(`data: ${JSON.stringify({ error })}\n\n`);
}

function promptBudgetFromWire(body) {
  check(
    Array.isArray(body.messages) &&
      body.messages.length > 0 &&
      body.messages.every(({ content }) => typeof content === "string"),
    "request-notice-adoption-wire-prompt",
  );
  check(
    !body.response_format && (body.tools === undefined || body.tools.length === 0),
    "request-notice-adoption-wire-shape",
  );
  return {
    prompt: countGatewayPromptTokens({ messages: body.messages }),
    output: compatibilityOutput(body).cap,
  };
}

function assertWireFits({ prompt, output }, reported) {
  check(prompt + output <= reported, "request-notice-adoption-oversized-retry");
}

function sendReportedWindow(sample, response, body, answer) {
  check(sample.calls.length < 2, "request-notice-adoption-attempt-count");
  const budget = promptBudgetFromWire(body);
  if (sample.calls.length === 0) {
    // The same prompt and output allowance cannot fit the provider's smaller window.
    const window = budget.prompt + budget.output - 32;
    check(
      window >= 512 && body.messages.some(({ content }) => content.includes("shipmentRegion20")),
      "request-notice-adoption-premise",
    );
    sample.reported = window;
    sample.firstBudget = budget;
    sample.calls.push({ outcome: "reported-window", ...budget });
    response.writeHead(400, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        error: {
          message: `The request exceeds max_model_len=${window}. The request needs ${budget.prompt + budget.output} tokens.`,
          type: null,
          code: "context_length_exceeded",
        },
      }),
    );
    return;
  }
  assertWireFits(budget, sample.reported);
  sample.calls.push({ outcome: "answered", ...budget });
  sendFixtureChatAnswer(
    response,
    body,
    answer ?? `The shipment reference is ${sample.fact} [${sample.file}:1].`,
  );
}

function compatibilityOutput(body) {
  const fields = ["max_tokens", "max_completion_tokens"].filter((key) => Object.hasOwn(body, key));
  check(fields.length === 1, "request-notice-compatibility-field");
  const [field] = fields;
  const cap = body[field];
  check(Number.isSafeInteger(cap) && cap > 0, "request-notice-compatibility-cap");
  return { field, cap };
}

function compatibilityPrompt(body) {
  return JSON.stringify([body.model, body.messages, body.stream]);
}

function assertCompatibilityRedispatch(sample, body, switched) {
  const { field, cap } = compatibilityOutput(body);
  check(
    !Object.hasOwn(body, "stream_options") &&
      compatibilityPrompt(body) === sample.subject &&
      cap === sample.cap &&
      (field !== sample.field) === switched,
    "request-notice-compatibility-unmodified",
  );
  return field;
}

function compatibilityRefusal(sample, body, response) {
  let omitted;
  if (sample.calls.length === 0) {
    check(Object.hasOwn(body, "stream_options"), "request-notice-compatibility-field");
    const { field, cap } = compatibilityOutput(body);
    Object.assign(sample, { field, cap, subject: compatibilityPrompt(body) });
    omitted = "stream_options";
  } else {
    omitted = assertCompatibilityRedispatch(sample, body, false);
  }
  sample.calls.push({ outcome: "unsupported-parameter", omitted });
  response.writeHead(400, { "content-type": "application/json" });
  response.end(JSON.stringify({ error: { code: "unsupported_parameter", param: omitted } }));
}

async function serveRequestNotice(sample, request, response) {
  const raw = await copyFixtureInput(request);
  check(raw.includes(sample.question), "request-notice-provider-question");
  if (sample.fact !== undefined) check(raw.includes(sample.fact), "request-notice-provider-source");
  const body = JSON.parse(raw);
  if (sample.mode === "logical-ceiling" || sample.mode === "logical-repair") {
    replyLogicalSynthesis(sample, response, body);
    return;
  }
  if (sample.mode === "reported-window") {
    sendReportedWindow(sample, response, body);
    return;
  }
  if (sample.mode === "compatibility") {
    if (sample.calls.length < 2) {
      compatibilityRefusal(sample, body, response);
      return;
    }
    check(sample.calls.length === 2, "request-notice-compatibility-physical-calls");
    const field = assertCompatibilityRedispatch(sample, body, true);
    await mustReject("request-notice-compatibility-unmodified", () =>
      assertCompatibilityRedispatch(sample, { ...body, [field]: body[field] + 1 }, true),
    );
    sample.calls.push({ outcome: "answered" });
    sendFixtureChatAnswer(
      response,
      body,
      `The shipment reference is ${sample.fact} [${sample.file}:1].`,
    );
    return;
  }
  sample.calls.push({ outcome: sample.mode, streamed: body.stream === true });
  sendOverflow(response, sample.mode, body);
}

function requestNoticeProvider() {
  let active;
  return {
    arm(fixture) {
      check(active === undefined, "request-notice-already-armed");
      active = { ...fixture, received: 0, calls: [], failure: undefined };
      return active;
    },
    disarm() {
      active = undefined;
    },
    intercept(request, response) {
      const sample = active;
      if (sample === undefined) return false;
      sample.received++;
      void serveRequestNotice(sample, request, response).catch((error) => {
        sample.failure = failureCode(error);
        response.destroy();
      });
      return true;
    },
  };
}

function requestNoticeSession(options, provider) {
  return prepareGroundedSession({ ...options, env: undefined }, provider, {
    name: "Context notice lab",
    errorCode: "request-notice-project",
    mode: 0o700,
  });
}

async function localizedNoticeChat(session, language, title, sourceFixture) {
  // openChat checks the English composer before the lab selects its locale; each private Chat
  // document then mounts the installed translation surface from the existing locale preference.
  await session.page.evaluate(() => globalThis.localStorage.setItem("keiko.locale", "en"));
  const chat = await openChat(session, title);
  try {
    if (sourceFixture !== undefined) await connected(chat, session.projectPath, sourceFixture.file);
    const seed = await chat.page.addInitScript(
      (locale) => globalThis.localStorage.setItem("keiko.locale", locale),
      language,
    );
    try {
      await chat.page.reload();
    } finally {
      await seed.dispose();
    }
    await expect(chat.page.locator("html")).toHaveAttribute("data-locale", language);
    const ui = chat.page.locator('[data-window-id="release-chat"]');
    const labels = OVERFLOW_COPY[language];
    const composer = ui.getByRole("textbox", { name: labels.messageLabel, exact: true });
    const send = ui.getByRole("button", { name: labels.sendLabel, exact: true });
    await expect(composer).toBeVisible();
    return { ...chat, region: ui, composer, send };
  } catch (error) {
    await chat.page.close();
    throw error;
  }
}

async function submitRequestNotice(chat, route, question) {
  await chat.composer.fill(question);
  const [response] = await Promise.all([
    waitForChatTurn(chat.page, (request) => request.url().endsWith(route)),
    chat.send.click(),
  ]);
  return response;
}

function streamTerminalError(raw) {
  const names = [];
  const errors = [];
  for (const block of raw.split(/\r?\n\r?\n/u)) {
    const lines = block.split(/\r?\n/u);
    const name = lines
      .find((line) => line.startsWith("event:"))
      ?.slice(6)
      .trim();
    if (name === undefined) continue;
    names.push(name);
    if (name === "error") {
      const data = lines
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim());
      errors.push(JSON.parse(data.join("\n")));
    }
  }
  check(
    errors.length === 1 &&
      names.at(-1) === "error" &&
      names.filter((name) => ["error", "done", "cancelled"].includes(name)).length === 1,
    "request-notice-stream-terminal",
  );
  return errors[0];
}

async function readOverflowResponse(chat, response, mode) {
  if (mode === "stream-overflow") {
    const media = await response.headerValue("Content-Type");
    check(
      response.status() === 200 && media?.startsWith("text/event-stream"),
      "request-notice-stream-response",
    );
    const { id, body } = await readInstalledStream(chat.page, response);
    check(!body.includes(OVERFLOW_WITNESS), "request-notice-provider-body-exposed");
    const event = streamTerminalError(body);
    check(event.correlationId === id, "request-notice-stream-correlation");
    await mustReject("request-notice-stream-terminal", () =>
      streamTerminalError("event: cancelled\ndata: {}\n\n" + body),
    );
    return { correlation: id, code: event.code, status: response.status() };
  }
  const raw = await response.text();
  check(!raw.includes(OVERFLOW_WITNESS), "request-notice-provider-body-exposed");
  const correlation = await response.headerValue("X-Keiko-Correlation-Id");
  check(correlation, "request-notice-correlation-missing");
  const error = JSON.parse(raw).error;
  return { correlation, code: error?.code, status: response.status() };
}

function assertOverflowDisposition(observed, expectedStatus) {
  check(
    observed.code === OVERFLOW_CODE && observed.status === expectedStatus,
    "request-notice-overflow-disposition",
  );
}

async function assertLocalizedOverflow(chat, language, correlation) {
  const copy = OVERFLOW_COPY[language];
  const notice = chat.region.locator(errorNotice).filter({
    has: chat.page.getByText(OVERFLOW_CODE, { exact: true }),
  });
  await expect(notice.getByText(copy.title, { exact: true })).toBeVisible();
  const announced = notice.getByRole("alert");
  await expect(announced).toContainText(correlation);
  // Releases differ in the elements around these words, never in the words or their order.
  const announcement = [copy.title, copy.explanation, copy.action].map((words) =>
    RegExp.escape(words),
  );
  await expect(announced).toContainText(new RegExp(announcement.join("\\s*"), "u"));
  await expect(chat.region.getByText(ATTEMPT_REFUSAL_CODE, { exact: true })).toHaveCount(0);
  await expect(chat.region.getByText(copy.refusalTitle, { exact: true })).toHaveCount(0);
}

function assertNoProviderBody(log) {
  check(!JSON.stringify(log).includes(OVERFLOW_WITNESS), "request-notice-provider-body-in-log");
}

async function assertOverflowActivity(stateDir, sample, fate) {
  await expect(() => {
    const log = logRows(stateDir);
    const rows = log.filter((row) => row.correlationId === sample.correlation);
    check(
      rows.some((row) => row.op === fate),
      "request-notice-overflow-log",
    );
    check(
      rows.some((row) => row.op === "server.diagnostic.failure" && row.code === OVERFLOW_CODE),
      "request-notice-overflow-diagnostic-code",
    );
    assertNoProviderBody(log);
    check(
      !rows.some((row) => row.code === ATTEMPT_REFUSAL_CODE),
      "request-notice-log-misclassified",
    );
  }).toPass({ timeout: 5000 });
  // The body must be found on a line without any correlation as well.
  await mustReject("request-notice-provider-body-in-log", () =>
    assertNoProviderBody([...logRows(stateDir), { detail: OVERFLOW_WITNESS }]),
  );
}

function closeNoticeChat(model, chat) {
  model.disarm();
  return chat.page.close();
}

async function observeOverflow(session, model, language, mode, fixture) {
  const grounded = mode === "grounded-overflow";
  const question = grounded ? fixture.question : "Explain the ordinary context window fixture.";
  const chat = await localizedNoticeChat(session, language, mode, grounded ? fixture : undefined);
  const scripted = model.arm({ mode, question, fact: grounded ? fixture.fact : undefined });
  return withCaseCleanup(
    readOverflowTrial(session, chat, scripted, { grounded, question, language, mode }),
    () => closeNoticeChat(model, chat),
  );
}

async function readOverflowTrial(session, chat, scripted, { grounded, question, language, mode }) {
  const route = grounded ? groundedNoticeRoute : streamedNoticeRoute;
  if (!grounded) await observeInstalledStream(chat.page, route);
  const response = await submitRequestNotice(chat, route, question);
  check(scripted.failure === undefined, scripted.failure);
  const result = await readOverflowResponse(chat, response, mode);
  assertOverflowDisposition(result, grounded ? 502 : 200);
  await assertLocalizedOverflow(chat, language, result.correlation);
  await assertOverflowActivity(
    session.stateDir,
    result,
    grounded ? "gateway.chat.failed" : "gateway.stream.failed",
  );
  check(
    scripted.calls.length === 1 && scripted.calls[0].outcome === mode,
    "request-notice-overflow-retried",
  );
  check(
    (await chat.messages()).every(({ role, content }) => role !== "assistant" || !content.trim()),
    "request-notice-fabricated-answer",
  );
  return result;
}

export async function verifyLocalizedOverflow(session, model, language, fixture) {
  const grounded = await observeOverflow(session, model, language, "grounded-overflow", fixture);
  const streamed = await observeOverflow(session, model, language, "stream-overflow", fixture);
  check(grounded.correlation !== streamed.correlation, "request-notice-reused-correlation");
  return { grounded, streamed };
}

function assertCompatibilityReceipt(rows, correlation, field) {
  const related = rows.filter((row) => row.correlationId === correlation);
  const details = related.filter(({ op }) => op === "search.connected-context.answer-details");
  check(
    details.length === 1 &&
      details[0].synthesisCallCount === 1 &&
      details[0].completedSynthesisCallCount === 1,
    "request-notice-compatibility-logical-count",
  );
  const retries = related.filter(({ op }) => op === "chat.request.compatibility-retry");
  check(
    isDeepStrictEqual(
      retries.map(({ omittedField }) => omittedField),
      ["stream_options", field],
    ) && retries.every(({ level, status }) => level === "warn" && status === 400),
    "request-notice-compatibility-retry-evidence",
  );
}

async function readCompatibilityReceipt(stateDir, correlation, field) {
  await expect(() => assertCompatibilityReceipt(logRows(stateDir), correlation, field)).toPass({
    timeout: 5000,
  });
  const rows = logRows(stateDir);
  await mustReject("request-notice-compatibility-logical-count", () =>
    assertCompatibilityReceipt(
      rows.map((row) =>
        row.op === "search.connected-context.answer-details" && row.correlationId === correlation
          ? { ...row, synthesisCallCount: 2 }
          : row,
      ),
      correlation,
      field,
    ),
  );
}

// Two provider compatibility refusals occur within the same logical attempt under the shipped
// wait policy. The third physical call must reach the provider and complete the same request.
export async function verifyCompatibilityNoticeControl(
  session,
  model,
  language,
  fixture,
  overflow,
) {
  const chat = await localizedNoticeChat(
    session,
    language,
    "Compatibility request control",
    fixture,
  );
  const scripted = model.arm({ ...fixture, mode: "compatibility" });
  return withCaseCleanup(readCompatibilityTrial(session, chat, scripted, fixture, overflow), () =>
    closeNoticeChat(model, chat),
  );
}

async function readCompatibilityTrial(session, chat, scripted, fixture, overflow) {
  const route = "/api/chats/messages/grounded";
  const response = await submitRequestNotice(chat, route, fixture.question);
  check(scripted.failure === undefined, scripted.failure);
  check(response.status() === 200, "request-notice-compatibility-not-recovered");
  const result = await response.json();
  check(
    result.citations.some(({ scopePath }) => scopePath === fixture.file),
    "request-notice-compatibility-citation",
  );
  await completedReply(chat, 1, fixture.fact);
  check(
    scripted.calls.length === 3 &&
      scripted.calls[0].omitted === "stream_options" &&
      ["max_tokens", "max_completion_tokens"].includes(scripted.calls[1].omitted) &&
      scripted.calls[2].outcome === "answered",
    "request-notice-compatibility-physical-calls",
  );
  const correlation = await response.headerValue("X-Keiko-Correlation-Id");
  check(
    correlation && correlation !== overflow.grounded.correlation,
    "request-notice-control-correlation",
  );
  await readCompatibilityReceipt(session.stateDir, correlation, scripted.calls[1].omitted);
  for (const code of [ATTEMPT_REFUSAL_CODE, OVERFLOW_CODE])
    await expect(chat.region.getByText(code, { exact: true })).toHaveCount(0);
  for (const changed of [{ status: response.status() }, { code: result.error?.code }])
    await mustReject("request-notice-overflow-disposition", () =>
      assertOverflowDisposition({ ...overflow.grounded, ...changed }, 502),
    );
}

function assertWindowAdoption(rows, correlation, reported) {
  const related = rows.filter((row) => row.correlationId === correlation);
  const adopted = related.filter(({ op }) => op === "gateway.context-window.adoption");
  check(
    adopted.length === 1 &&
      adopted[0].state === "adopted" &&
      adopted[0].contextWindow === reported &&
      adopted[0].loss === "none" &&
      adopted[0].completeness === "complete",
    "request-notice-adoption-log",
  );
  const retry = related.filter(({ op }) => op === "gateway.context-window.retry");
  check(
    retry.length === 1 &&
      retry[0].contextWindow === reported &&
      retry[0].plannedContextWindow > reported,
    "request-notice-adoption-replan",
  );
}

export async function verifyReportedWindow(session, model, language, fixture) {
  const chat = await localizedNoticeChat(session, language, "Reported window control", fixture);
  const scripted = model.arm({ ...fixture, mode: "reported-window" });
  return withCaseCleanup(readReportedWindowTrial(session, chat, scripted, fixture), () =>
    closeNoticeChat(model, chat),
  );
}

async function readReportedWindowTrial(session, chat, scripted, fixture) {
  const response = await submitRequestNotice(chat, groundedNoticeRoute, fixture.question);
  check(scripted.failure === undefined, scripted.failure);
  check(response.status() === 200, "request-notice-adoption-not-recovered");
  const result = await response.json();
  check(
    result.citations.some(({ scopePath }) => scopePath === fixture.file),
    "request-notice-adoption-citation",
  );
  await completedReply(chat, 1, fixture.fact);
  check(
    isDeepStrictEqual(
      scripted.calls.map(({ outcome }) => outcome),
      ["reported-window", "answered"],
    ),
    "request-notice-adoption-attempt-count",
  );
  const correlation = await response.headerValue("X-Keiko-Correlation-Id");
  check(correlation, "request-notice-control-correlation");
  await expect(() =>
    assertWindowAdoption(logRows(session.stateDir), correlation, scripted.reported),
  ).toPass({ timeout: 5000 });
  await mustReject("request-notice-adoption-log", () =>
    assertWindowAdoption(
      logRows(session.stateDir).filter(({ op }) => op !== "gateway.context-window.adoption"),
      correlation,
      scripted.reported,
    ),
  );
  await mustReject("request-notice-adoption-oversized-retry", () =>
    assertWireFits(scripted.firstBudget, scripted.reported),
  );
}

function reportedWindowSource(projectPath, label, fact) {
  const regions = Array.from(
    { length: 60 },
    (_, index) =>
      `export const shipmentRegion${index + 1} = "shipmentReference regional manifest branch ${index + 1} lists handled inventory and documented route changes";`,
  );
  return source(projectPath, label, regions.join("\n") + "\n", fact);
}

export async function installedContextOverflowNotices(options) {
  for (const language of ["en", "de"]) {
    const root = join(options.root, language);
    const model = requestNoticeProvider();
    const provider = await mockBarrier(root, model.intercept, { outputTokens: 128 });
    const resources = { provider, session: undefined };
    await withCaseCleanup(checkContextNotices(options, { root, language, model }, resources), () =>
      settleCaseCleanup(
        [() => resources.session?.stop(), () => provider.stop()],
        "request-notice-fixture-stop",
        "Context notice fixture shutdown failed",
      ),
    );
  }
  return { status: "passed", negativeControl: "passed" };
}

async function checkContextNotices(options, { root, language, model }, resources) {
  const session = (resources.session = await requestNoticeSession(
    { ...options, root },
    resources.provider,
  ));
  const fixture = source(session.projectPath, "ContextEvidence");
  const overflow = await verifyLocalizedOverflow(session, model, language, fixture);
  await verifyCompatibilityNoticeControl(session, model, language, fixture, overflow);
  const adoption = reportedWindowSource(session.projectPath, "ContextEvidenceReplan");
  await verifyReportedWindow(session, model, language, adoption);
}

const uncitedAnswerWarning =
  "This answer contains statements without an inline citation, so they cannot be traced to a source.";

function synthesisProse({ fact }) {
  return `The shipment reference is ${fact}.`;
}

function replyLogicalSynthesis(sample, response, body) {
  const prose = synthesisProse(sample);
  const markerOnly = body.messages?.some(
    ({ content }) =>
      typeof content === "string" &&
      content.includes('Return only JSON: {"insertions":') &&
      content.includes("Original answer:\n" + prose),
  );
  check(sample.calls.length < 2, "grounded-ceiling-third-provider-call");
  const repair = sample.mode === "logical-repair" && sample.calls.length === 1;
  check(markerOnly === repair, "grounded-ceiling-marker-only-request");
  if (sample.mode === "logical-ceiling") {
    sendReportedWindow(sample, response, body, prose);
    return;
  }
  sample.calls.push({
    outcome: repair ? "marker-repair" : "answered",
    ...promptBudgetFromWire(body),
  });
  const text = repair
    ? JSON.stringify({ insertions: [{ after: prose, marker: `[${sample.file}:1]` }] })
    : prose;
  sendFixtureChatAnswer(response, body, text);
}

function logicalSynthesisLedger(stateDir, answer, fixture) {
  const store = createNodeEvidenceStore(join(stateDir, "evidence"));
  const runId = answer.evidenceRunId;
  check(typeof runId === "string" && runId.startsWith("grounded-"), "grounded-ceiling-ledger");
  const manifest = loadEvidence(store, runId);
  const body = store.get(runId);
  check(
    manifest?.run.taskType === "connected-context" &&
      manifest.connectedContext?.summary.citationCount === answer.citations.length &&
      manifest.connectedContext.modelRequest.excerptContentPersisted === false &&
      typeof body === "string",
    "grounded-ceiling-ledger",
  );
  assertBodyFree(body, fixture);
  return manifest.usageTotals.requestCount;
}

function assertSynthesisLogPrivate(log, fixture) {
  const body = JSON.stringify(log);
  assertBodyFree(body, fixture);
  check(!body.includes(fixture.file), "grounded-ceiling-activity-path");
}

async function logicalSynthesisActivity(stateDir, correlation, fixture) {
  let log;
  let rows;
  const operation = "search.connected-context.answer-details";
  await expect
    .poll(() => {
      log = logRows(stateDir);
      rows = log.filter((row) => row.correlationId === correlation);
      return rows.some(({ op }) => op === operation);
    })
    .toBe(true);
  const details = rows.filter(({ op }) => op === operation);
  check(details.length === 1, "grounded-ceiling-activity-count");
  const [detail] = details;
  check(
    detail.level === "info" &&
      detail.loss === "none" &&
      detail.completeness === "complete" &&
      detail.answerKind === "answer" &&
      detail.filesInPrompt > 0 &&
      detail.followUpPassCount === 0 &&
      detail.followUpOutcome === "not-needed" &&
      detail.synthesisReservedOutputTokens === 0,
    "grounded-ceiling-activity",
  );
  assertSynthesisLogPrivate(log, fixture);
  // Both must be found on a line without any correlation as well.
  await mustReject("grounding-evidence-content", () =>
    assertSynthesisLogPrivate([...log, { detail: fixture.fact }], fixture),
  );
  await mustReject("grounded-ceiling-activity-path", () =>
    assertSynthesisLogPrivate([...log, { detail: fixture.file }], fixture),
  );
  return detail;
}

function verifyLogicalSynthesisHistory(messages, answer, question, expected, turnReference) {
  const assistant = messages.at(-1);
  const displayed = messages.map(({ id, role, content, canonicalTurnRef }) => ({
    id,
    role,
    content,
    canonicalTurnRef,
  }));
  check(
    isDeepStrictEqual(displayed, [
      {
        id: answer.userMessageId,
        role: "user",
        content: question,
        canonicalTurnRef: turnReference,
      },
      {
        id: answer.assistantMessageId,
        role: "assistant",
        content: expected,
        canonicalTurnRef: turnReference,
      },
    ]) &&
      assistant?.groundedAnswer?.evidenceRunId === answer.evidenceRunId &&
      isDeepStrictEqual(assistant?.groundedAnswer?.citations, answer.citations),
    "grounded-ceiling-history",
  );
  return assistant;
}

async function observeLogicalSynthesisAnswer(chat, answer, fixture, turnReference, evidence) {
  const repair = evidence.arm === "healthy";
  const prose = synthesisProse(fixture);
  const expected = repair ? `${prose} [${fixture.file}:1]` : prose;
  check(
    answer.groundingKind === "connected-context" &&
      answer.content === expected &&
      Array.isArray(answer.citations),
    "grounded-ceiling-answer",
  );
  const messages = await completedReply(chat, 1, prose);
  const assistant = verifyLogicalSynthesisHistory(
    messages,
    answer,
    fixture.question,
    expected,
    turnReference,
  );
  const message = chat.region.locator('article[data-role="assistant"]');
  await expect(message).toHaveCount(1);
  const warning = message.locator(".grounded-uncertainty").getByText(uncitedAnswerWarning, {
    exact: true,
  });
  const disclosure = message.locator(".grounded-answer > details.grounded-evidence-disclosure");
  const citation = disclosure.locator(".grounded-citations-wrap .grounded-citation");
  if (repair) {
    assertFileCitation(assistant, fixture.file, "grounded-ceiling-marker-citation");
    evidence.stage = "answer-warning";
    await expect(warning).toHaveCount(0);
    evidence.stage = "evidence-disclosure";
    const summary = disclosure.locator(":scope > summary.grounded-evidence-summary");
    check((await summary.count()) === 1, "grounded-ceiling-evidence-toggle");
    await summary.click();
    await expect(disclosure).toHaveJSProperty("open", true);
    evidence.stage = "visible-citation";
    await expect(citation).toBeVisible();
    await expect(citation).toContainText(fixture.file);
  } else {
    check(answer.citations.length === 0, "grounded-ceiling-marker-citation");
    evidence.stage = "answer-warning";
    await expect(warning).toBeVisible();
    evidence.stage = "visible-citation";
    await expect(citation).toHaveCount(0);
  }
}

function matchesLogicalSynthesisRequest(request, origin, chatId, question) {
  const url = new URL(request.url());
  if (url.origin !== origin || url.pathname !== groundedNoticeRoute || request.method() !== "POST")
    return false;
  const input = request.postDataJSON();
  return input?.chatId === chatId && input.content === question;
}

export function assertGroundedLogicalSynthesisResponse(status, requestId, responseId) {
  check(
    status === 200 &&
      isActivityLogCorrelationId(responseId) &&
      responseId !== ACTIVITY_LOG_UNKNOWN_CORRELATION_ID &&
      (requestId === null || requestId === responseId),
    "grounded-ceiling-response",
  );
}

async function requestLogicalSynthesis(chat, fixture, sample) {
  const origin = new URL(chat.page.url()).origin;
  const matches = (request) =>
    matchesLogicalSynthesisRequest(request, origin, chat.chat.id, fixture.question);
  await chat.composer.fill(fixture.question);
  const [request, response] = await Promise.all([
    chat.page.waitForRequest(matches),
    waitForChatTurn(chat.page, matches),
    chat.send.click(),
  ]);
  check(sample.failure === undefined, sample.failure);
  check(response.request() === request, "grounded-ceiling-original-request");
  const input = request.postDataJSON();
  check(
    typeof input.clientTurnId === "string" &&
      input.clientTurnId.length > 0 &&
      isGroundingScopeIdentity(input.expectedGroundingScopeIdentity),
    "grounded-ceiling-request",
  );
  const header = "X-Keiko-Correlation-Id";
  const correlation = await response.headerValue(header);
  assertGroundedLogicalSynthesisResponse(
    response.status(),
    await request.headerValue(header),
    correlation,
  );
  const turnReference = createHash("sha256")
    .update(canonicalDesktopChatTurnReferenceSeed(chat.chat.id, input.clientTurnId))
    .digest("hex");
  return { correlation, turnReference, answer: await response.json() };
}

function assertLogicalSynthesisWire(sample, output, repair) {
  check(sample.received === 2 && sample.calls.length === 2, "grounded-ceiling-physical-calls");
  const [first, second] = sample.calls;
  check(
    Number.isSafeInteger(output) && output > 0 && output < first.output && second.output > 0,
    "grounded-ceiling-remaining-output",
  );
  if (repair) {
    check(
      first.outcome === "answered" && second.outcome === "marker-repair",
      "grounded-ceiling-wire",
    );
    check(second.output < first.output, "grounded-ceiling-repair-output-grant");
  } else {
    check(
      first.outcome === "reported-window" && second.outcome === "answered",
      "grounded-ceiling-wire",
    );
    check(first.prompt + first.output > sample.reported, "grounded-ceiling-window-premise");
    assertWireFits(second, sample.reported);
    check(output < second.output, "grounded-ceiling-remaining-output");
  }
}

async function completeGroundedLogicalSynthesis(session, chat, fixture, sample, evidence) {
  evidence.stage = "request";
  const { correlation, turnReference, answer } = await requestLogicalSynthesis(
    chat,
    fixture,
    sample,
  );
  const repair = evidence.arm === "healthy";
  evidence.stage = "provider";
  assertLogicalSynthesisWire(sample, answer.contextPack?.usage.modelOutputTokens, repair);
  evidence.stage = "visible-answer";
  await observeLogicalSynthesisAnswer(chat, answer, fixture, turnReference, evidence);
  evidence.stage = "ledger";
  if (!repair) assertWindowAdoption(logRows(session.stateDir), correlation, sample.reported);
  const detail = await logicalSynthesisActivity(session.stateDir, correlation, fixture);
  return {
    correlation,
    physicalCalls: sample.received,
    logicalCalls: detail.synthesisCallCount,
    completedCalls: detail.completedSynthesisCallCount,
    ledgerRequests: logicalSynthesisLedger(session.stateDir, answer, fixture),
    repair: detail.citationRepairDisposition,
    citations: answer.citations.length,
  };
}

async function observeGroundedLogicalSynthesis(session, model, fixture, evidence) {
  const chat = await localizedNoticeChat(session, "en", "Grounded synthesis grant", fixture);
  const mode = evidence.arm === "healthy" ? "logical-repair" : "logical-ceiling";
  const sample = model.arm({ ...fixture, mode });
  return withCaseCleanup(
    completeGroundedLogicalSynthesis(session, chat, fixture, sample, evidence),
    () => {
      evidence.physicalCalls = sample.received;
      model.disarm();
      return chat.page.close();
    },
  );
}

export function assertGroundedLogicalSynthesisCeiling(receipt) {
  check(
    receipt.physicalCalls === 2 && receipt.logicalCalls === 2,
    "grounded-ceiling-attempt-counts",
  );
  check(
    receipt.completedCalls === 1 &&
      receipt.ledgerRequests === 1 &&
      receipt.repair === "skipped-budget" &&
      receipt.citations === 0,
    "grounded-ceiling-refusal",
  );
}

export function proveGroundedLogicalSynthesisCeiling(receipt) {
  assertGroundedLogicalSynthesisCeiling(receipt);
}

export async function rejectGroundedLogicalSynthesisCeiling(receipt) {
  check(
    receipt.physicalCalls === 2 &&
      receipt.logicalCalls === 2 &&
      receipt.completedCalls === 2 &&
      receipt.ledgerRequests === 2 &&
      receipt.repair === "applied" &&
      receipt.citations === 1,
    "grounded-ceiling-healthy-repair",
  );
  await mustReject("grounded-ceiling-refusal", () =>
    assertGroundedLogicalSynthesisCeiling(receipt),
  );
}

async function exerciseGroundedLogicalSynthesis(session, model, fact, evidence) {
  const fixture = reportedWindowSource(session.projectPath, "LogicalSynthesisEvidence", fact);
  for (const value of [session.projectPath, fixture.question, fixture.fact]) {
    holdDiagnosticSecret(value);
  }
  const receipt = await observeGroundedLogicalSynthesis(session, model, fixture, evidence);
  evidence.stage = "verdict";
  evidence.observed = receipt;
  if (evidence.arm === "healthy") await rejectGroundedLogicalSynthesisCeiling(receipt);
  else proveGroundedLogicalSynthesisCeiling(receipt);
  evidence.stage = "cleanup";
  return receipt.correlation;
}

async function openGroundedLogicalSynthesisSession(options, model, provider, fact, evidence) {
  const session = await requestNoticeSession(options, provider);
  return withCaseCleanup(
    exerciseGroundedLogicalSynthesis(session, model, fact, evidence),
    session.stop,
  );
}

async function runGroundedLogicalSynthesisTrial(options, fact, evidence) {
  const root = join(options.root, evidence.arm);
  mkdirSync(root, { mode: 0o700 });
  const model = requestNoticeProvider();
  const provider = await mockBarrier(root, model.intercept);
  return withCaseCleanup(
    openGroundedLogicalSynthesisSession({ ...options, root }, model, provider, fact, evidence),
    provider.stop,
  );
}

const synthesisTrialStages = new Set([
  "setup",
  "request",
  "provider",
  "visible-answer",
  "answer-warning",
  "evidence-disclosure",
  "visible-citation",
  "ledger",
  "verdict",
  "cleanup",
]);

function synthesisTrialResult({ result, evidence }) {
  const counts = {};
  for (const name of ["logicalCalls", "completedCalls", "ledgerRequests", "citations"]) {
    const count = evidence.observed?.[name];
    if (Number.isSafeInteger(count) && count >= 0) counts[name] = count;
  }
  return {
    arm: evidence.arm === "healthy" ? "healthy" : "ceiling",
    stage: synthesisTrialStages.has(evidence.stage) ? evidence.stage : "setup",
    physicalCalls: Number.isSafeInteger(evidence.physicalCalls) ? evidence.physicalCalls : 0,
    ...counts,
    status: result.status === "fulfilled" ? "passed" : "failed",
    code: result.status === "rejected" ? failureCode(result.reason) : undefined,
  };
}

export function assertGroundedLogicalSynthesisTrials(trials) {
  const outcomes = trials.map(synthesisTrialResult);
  const failed = outcomes.find(({ status }) => status === "failed");
  if (failed === undefined) return;
  const cause = new Error(JSON.stringify(outcomes));
  Reflect.deleteProperty(cause, "stack");
  try {
    check(false, failed.code, { cause });
  } catch (error) {
    Reflect.deleteProperty(error, "stack");
    throw error;
  }
}

export async function installedGroundedLogicalSynthesisCeiling(options) {
  const fact = shipmentReference();
  const healthy = { arm: "healthy", stage: "setup", physicalCalls: 0 };
  const ceiling = { arm: "ceiling", stage: "setup", physicalCalls: 0 };
  const [control] = await Promise.allSettled([
    runGroundedLogicalSynthesisTrial(options, fact, healthy),
  ]);
  const [exhausted] = await Promise.allSettled([
    runGroundedLogicalSynthesisTrial(options, fact, ceiling),
  ]);
  assertGroundedLogicalSynthesisTrials([
    { result: control, evidence: healthy },
    { result: exhausted, evidence: ceiling },
  ]);
  check(control.value !== exhausted.value, "grounded-ceiling-reused-correlation");
  return { status: "passed", negativeControl: "passed", logicalAttempts: 2 };
}
