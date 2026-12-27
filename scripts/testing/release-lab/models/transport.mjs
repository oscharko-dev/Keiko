import { Buffer } from "node:buffer";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { isIP } from "node:net";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { URL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { expect } from "@playwright/test";
import { readOwnerPrivateFile } from "@oscharko-dev/keiko-security/owner-private-file";
import { importBuilt } from "../../coding-workbench-lab/lab-common.mjs";
import { logRows } from "../chat/draft-evidence.mjs";
import { waitForChatTurn } from "../chat/turn-answer.mjs";
import { connected } from "../chat/grounded-evidence.mjs";
import {
  activate,
  activeSession,
  completedReply,
  observeInstalledStream,
  openChat,
  readInstalledStream,
  waitForRenderedReply,
} from "../chat/session.mjs";
import { assertTheme } from "../desktop/chat.mjs";
import { check, mustReject, parsePrivateLabConfig, withCaseCleanup } from "../desktop/proof.mjs";
import { browserContext, startInstalledDesktop } from "../desktop/installed-desktop.mjs";
import { holdDiagnosticSecret, readJson } from "../qualification/installed.mjs";
import { mockBarrier } from "./mock-barrier.mjs";
import { observedModel } from "./observed-model.mjs";

const chatStream = "/api/desktop/chat/stream";
const regenerate = "/api/desktop/chat/regenerate";
const grounded = "/api/chats/messages/grounded";

async function captureAction({ page }, path, action) {
  const [response] = await Promise.all([
    waitForChatTurn(page, (request) => new URL(request.url()).pathname === path),
    action(),
  ]);
  return response;
}

async function sendTurn(chat, path, prompt) {
  await chat.composer.fill(prompt);
  return captureAction(chat, path, () => chat.send.click());
}

function replies(rows) {
  return rows.filter((row) => row.role === "assistant");
}

function operations(rows, op) {
  return rows.filter((row) => row.op === op);
}

function assertRetry({ attempts, rows }, { kind, status }) {
  check(
    attempts.length === 2 && attempts[0].kind === kind && attempts[1].kind === "forward",
    "gateway-attempt-count",
  );
  const scheduled = operations(rows, "gateway.retry.scheduled");
  check(
    scheduled.length === 1 &&
      scheduled[0].reason === "retryable-error" &&
      scheduled[0].attempt === 1 &&
      (status === undefined || scheduled[0].httpStatus === status),
    "gateway-retry-reason",
  );
  if (kind === "rate-limit") assertRetryAfter(scheduled[0], attempts);
}

function assertRetryAfter(scheduled, attempts) {
  check(
    scheduled.retryAfterHeader === "valid" &&
      scheduled.retryAfterMs === 1000 &&
      scheduled.delayMs >= 1000 &&
      attempts[1].receivedAt - attempts[0].sentAt >= 1000,
    "gateway-retry-after",
  );
}

function assertSingleReply(messages, prompt, answer) {
  const users = messages.filter((row) => row.role === "user");
  const assistant = replies(messages);
  check(
    users.length === 1 && users[0].content === prompt && assistant.length === 1,
    "gateway-duplicated-turn",
  );
  check(assistant[0].id && assistant[0].content.includes(answer), "gateway-answer-not-committed");
}

async function observedRows(stateDir, response, terminal) {
  const correlation = await response.headerValue("X-Keiko-Correlation-Id");
  check(correlation, "gateway-transport-identity");
  let rows;
  await expect
    .poll(() => {
      rows = logRows(stateDir).filter((row) => row.correlationId === correlation);
      return operations(rows, terminal).length;
    })
    .toBe(1);
  check(
    rows.every((row) => row.loss === "none" && row.completeness === "complete"),
    "gateway-transport-evidence-loss",
  );
  return rows;
}

function assertMeasured(logged) {
  check(
    Number.isSafeInteger(logged.promptTokens) &&
      logged.promptTokens > 0 &&
      Number.isSafeInteger(logged.completionTokens) &&
      logged.completionTokens > 0,
    "gateway-usage-unmeasured",
  );
}

function assertUsage(usage, logged) {
  assertMeasured(logged);
  check(
    usage?.promptTokens === logged.promptTokens &&
      usage.completionTokens === logged.completionTokens,
    "gateway-usage-mismatch",
  );
}

function wireTerminal(body, name) {
  const events = [...body.matchAll(/^event:[ \t]*(done|error|cancelled)[ \t]*\r?$/gmu)];
  check(events.length === 1 && events[0][1] === name, "gateway-stream-terminal");
  const frame = body.slice(events[0].index).split(/\r?\n\r?\n/u, 1)[0];
  const data = frame.split(/\r?\n/u).filter((line) => line.startsWith("data:"));
  check(data.length === 1, "gateway-stream-terminal-payload");
  return parsePrivateLabConfig(data[0].slice("data:".length), "gateway-stream-terminal-payload");
}

function assertWireFailure(payload, id) {
  check(
    payload.correlationId === id &&
      typeof payload.code === "string" &&
      /^[A-Z][A-Z0-9_]+$/u.test(payload.code) &&
      payload.code !== "INTERNAL" &&
      typeof payload.message === "string" &&
      payload.message.trim().length > 0,
    "gateway-stream-error-payload",
  );
}

async function observeTerminal(chat, response, event) {
  const { id, body } = await readInstalledStream(chat.page, response);
  await mustReject("gateway-stream-terminal", () =>
    wireTerminal("event: cancelled\ndata: {}\n\n" + body, event),
  );
  const payload = wireTerminal(body, event);
  if (event === "error") {
    assertWireFailure(payload, id);
    await mustReject("gateway-stream-error-payload", () =>
      assertWireFailure({ ...payload, correlationId: undefined }, id),
    );
  }
  return payload;
}

function outcomeCode() {
  return "STOCK" + randomBytes(5).toString("hex").toUpperCase();
}

async function reloadReply(chat, answer) {
  await chat.page.reload();
  const assistant = chat.region.locator('[data-role="assistant"] .chat-msg-content');
  await expect.poll(() => assistant.count()).toBe(1);
  await waitForRenderedReply(assistant, answer);
}

async function rejectRetryLoss(attempts, rows, fault) {
  await mustReject("gateway-attempt-count", () =>
    assertRetry({ attempts: attempts.slice(1), rows }, fault),
  );
  if (fault.kind !== "rate-limit") return;
  const early = [attempts[0], { ...attempts[1], receivedAt: attempts[0].sentAt }];
  await mustReject("gateway-retry-after", () => assertRetry({ attempts: early, rows }, fault));
}

async function recoveredSend(session, proxy, stateDir, fault) {
  const chat = await openChat(session, "Transport " + fault.kind);
  await withCaseCleanup(verifyRecoveredSend(chat, proxy, stateDir, fault), () => chat.page.close());
}

async function verifyRecoveredSend(chat, proxy, stateDir, fault) {
  await observeInstalledStream(chat.page, chatStream);
  const answer = outcomeCode();
  const prompt = "Return only " + answer + ".";
  const phase = proxy.faultNextChat([fault.kind], answer);
  const response = await sendTurn(chat, chatStream, prompt);
  check(response.ok(), "gateway-stream-not-accepted");
  const messages = await completedReply(chat, 1, answer);
  const rows = await observedRows(stateDir, response, "gateway.stream.completed");
  const { usage } = await observeTerminal(chat, response, "done");
  const [logged] = operations(rows, "gateway.stream.completed");
  assertUsage(usage, logged);
  await mustReject("gateway-usage-mismatch", () =>
    assertUsage({ ...usage, completionTokens: usage.completionTokens * 2 }, logged),
  );
  phase.finish();
  const { attempts } = phase;
  assertRetry({ attempts, rows }, fault);
  assertSingleReply(messages, prompt, answer);
  await reloadReply(chat, answer);
  await rejectRetryLoss(attempts, rows, fault);
}

function assertNoReplay({ attempts, rows }, afterContent) {
  check(attempts.length === 1, "gateway-replayed-transport");
  check(operations(rows, "gateway.retry.scheduled").length === 0, "gateway-unexpected-retry");
  check(
    operations(rows, "gateway.stream.completed").length === 0,
    "gateway-committed-failed-stream",
  );
  const [failed] = operations(rows, "gateway.stream.failed");
  check(
    failed?.afterFirstChunk === afterContent && failed.chunkCount > 0 === afterContent,
    "gateway-failure-content-boundary",
  );
}

async function breakAfterContent(chat, attempts, answer) {
  const assistant = chat.region.locator('[data-role="assistant"] .chat-msg-content');
  await waitForRenderedReply(assistant, answer, 30000);
  await expect.poll(() => attempts[0]?.terminalHeld).toBe(true);
  attempts[0].cut();
  check(attempts[0].cutApplied, "gateway-transport-cut-not-applied");
}

async function refusedSend(session, proxy, stateDir, afterContent) {
  const fault = afterContent ? "reset-after-content" : "rejected";
  const chat = await openChat(session, "Transport " + fault);
  await withCaseCleanup(verifyRefusedSend(chat, proxy, stateDir, fault, afterContent), () =>
    chat.page.close(),
  );
}

async function verifyRefusedSend(chat, proxy, stateDir, fault, afterContent) {
  await observeInstalledStream(chat.page, chatStream);
  const answer = outcomeCode();
  const prompt = "Start with " + answer + ". Then write five short paragraphs about rain gauges.";
  const phase = proxy.faultNextChat([fault], answer);
  const { attempts } = phase;
  const response = await sendTurn(chat, chatStream, prompt);
  if (afterContent) await breakAfterContent(chat, attempts, answer);
  const rows = await observedRows(stateDir, response, "gateway.stream.failed");
  await observeTerminal(chat, response, "error");
  await expect(
    chat.region.getByRole("button", { name: "Cancel response", exact: true }),
  ).toHaveCount(0);
  phase.finish();
  assertNoReplay({ attempts, rows }, afterContent);
  check(replies(await chat.messages()).length === 0, "gateway-committed-failed-stream");
  await mustReject("gateway-replayed-transport", () =>
    assertNoReplay({ attempts: [...attempts, attempts[0]], rows }, afterContent),
  );
}

async function recoveredRegeneration(session, proxy, stateDir) {
  const chat = await openChat(session, "Transport regeneration");
  await withCaseCleanup(verifyRecoveredRegeneration(chat, proxy, stateDir), () =>
    chat.page.close(),
  );
}

async function verifyRecoveredRegeneration(chat, proxy, stateDir) {
  const answer = outcomeCode();
  const prompt = "Return only " + answer + ".";
  check((await sendTurn(chat, chatStream, prompt)).ok(), "gateway-regeneration-prior-send");
  const initial = await completedReply(chat, 1, answer);
  const fault = { kind: "rate-limit", status: 429 };
  const phase = proxy.faultNextChat([fault.kind], answer);
  const response = await captureAction(chat, regenerate, () =>
    chat.region.getByRole("button", { name: "Regenerate response", exact: true }).click(),
  );
  check(response.ok(), "gateway-regeneration-failed");
  const rows = await observedRows(stateDir, response, "gateway.chat.completed");
  const [logged] = operations(rows, "gateway.chat.completed");
  assertUsage((await response.json()).usage, logged);
  const messages = await completedReply(chat, 1, answer);
  phase.finish();
  assertRetry({ attempts: phase.attempts, rows }, fault);
  assertSingleReply(messages, prompt, answer);
  check(
    messages[0].id === initial[0].id && messages[1].id === initial[1].id,
    "gateway-version-ownership",
  );
  await expect(chat.region.getByText("Version 2 of 2", { exact: true })).toBeVisible();
  await reloadReply(chat, answer);
  await expect(chat.region.getByText("Version 2 of 2", { exact: true })).toBeVisible();
}

async function recoveredGrounding(session, proxy, stateDir) {
  const chat = await openChat(session, "Transport grounded answer");
  await withCaseCleanup(verifyRecoveredGrounding(chat, session, proxy, stateDir), () =>
    chat.page.close(),
  );
}

async function verifyRecoveredGrounding(chat, session, proxy, stateDir) {
  const file = "inventory.ts";
  const answer = outcomeCode();
  writeFileSync(join(session.projectPath, file), `export const inventory = "${answer}";\n`, {
    flag: "wx",
  });
  await connected(chat, session.projectPath, file);
  const fault = { kind: "rate-limit", status: 429 };
  const phase = proxy.faultNextChat([fault.kind], answer);
  const { attempts } = phase;
  const prompt = "What exact value does inventory have in inventory.ts? Cite the file.";
  const response = await sendTurn(chat, grounded, prompt);
  check(response.ok(), "gateway-grounded-retry-failed");
  const result = await response.json();
  check(
    result.citations.some(({ scopePath }) => scopePath === file),
    "gateway-grounded-source",
  );
  const rows = await observedRows(stateDir, response, "search.connected-context.completed");
  phase.finish();
  assertRetry({ attempts, rows }, fault);
  assertGroundedSynthesis(rows);
  assertGroundedOutputUsage(result.contextPack, rows);
  await rejectPhysicalSynthesisCount(rows, attempts.length);
  await rejectGroundedOutputUsage(result.contextPack, rows);
  const messages = await completedReply(chat, 1, answer);
  assertSingleReply(messages, prompt, answer);
  check(
    messages[0].id === result.userMessageId && messages[1].id === result.assistantMessageId,
    "gateway-grounded-history-ownership",
  );
  await reloadReply(chat, answer);
}

function groundedUsageEvidence(rows) {
  const dispatches = operations(rows, "chat.request.dispatch");
  const completions = operations(rows, "gateway.chat.completed");
  const answers = operations(rows, "search.connected-context.answer-details");
  const totals = operations(rows, "search.connected-context.completed");
  check(
    dispatches.length === 2 &&
      completions.length === 1 &&
      answers.length === 1 &&
      totals.length === 1 &&
      totals[0].activityDetailStatus === "complete" &&
      rows.indexOf(totals[0]) < rows.indexOf(dispatches[0]),
    "gateway-grounded-usage-evidence",
  );
  return { dispatches, logged: completions[0], answer: answers[0], retrieval: totals[0] };
}

function tokenAccountingCause(fields) {
  const counts = Object.entries(fields).map(([field, value]) => [
    field,
    Number.isSafeInteger(value) ? value : null,
  ]);
  return { cause: new Error(JSON.stringify(Object.fromEntries(counts))) };
}

export function assertGroundedOutputUsage({ usage, budget }, rows) {
  const { dispatches, logged, answer, retrieval } = groundedUsageEvidence(rows);
  assertMeasured(logged);
  const outputGrant = budget.modelOutputTokensMax;
  const retrievalOutput = retrieval.usageModelOutputTokens;
  const dispatchedGrants = dispatches.map(({ maxOutputTokens }) => maxOutputTokens);
  const reserved = answer.synthesisReservedOutputTokens;
  check(
    Number.isSafeInteger(outputGrant) &&
      Number.isSafeInteger(retrievalOutput) &&
      retrievalOutput >= 0 &&
      dispatchedGrants.every(
        (grant) =>
          Number.isSafeInteger(grant) && grant > 0 && grant <= outputGrant - retrievalOutput,
      ) &&
      reserved === dispatchedGrants[0],
    "gateway-grounded-retry-reservation",
    tokenAccountingCause({
      outputGrant,
      retrievalOutput,
      failedGrant: dispatchedGrants[0],
      retryGrant: dispatchedGrants[1],
      reserved,
    }),
  );

  assertGroundedInputUsage(usage, budget, retrieval, logged);

  // The retrieval journal precedes synthesis. The failed transport retains its unknown output
  // reservation while the completion row measures only the successful request.
  const expected = Math.min(retrievalOutput + logged.completionTokens + reserved, outputGrant);
  check(
    usage.modelOutputTokens === expected,
    "gateway-grounded-output-usage",
    tokenAccountingCause({
      outputGrant,
      retrievalOutput,
      reserved,
      measured: logged.completionTokens,
      expected,
      reported: usage.modelOutputTokens,
    }),
  );
}

function assertGroundedInputUsage(usage, budget, retrieval, logged) {
  const inputGrant = budget.modelInputTokensMax;
  const retrievalInput = retrieval.usageModelInputTokens;
  const prompt = Math.min(retrievalInput + logged.promptTokens, inputGrant);
  check(
    Number.isSafeInteger(inputGrant) &&
      Number.isSafeInteger(retrievalInput) &&
      retrievalInput >= 0 &&
      retrievalInput < inputGrant &&
      Number.isSafeInteger(usage.modelInputTokens) &&
      prompt > 0 &&
      usage.modelInputTokens >= prompt &&
      usage.modelInputTokens <= inputGrant,
    "gateway-grounded-prompt-usage",
    tokenAccountingCause({
      inputGrant,
      retrievalInput,
      measured: logged.promptTokens,
      minimum: prompt,
      reported: usage.modelInputTokens,
    }),
  );
}

async function rejectGroundedOutputUsage(pack, rows) {
  const unreserved = rows.map((row) =>
    row.op === "search.connected-context.answer-details"
      ? { ...row, synthesisReservedOutputTokens: 0 }
      : row,
  );
  await mustReject("gateway-grounded-retry-reservation", () =>
    assertGroundedOutputUsage(pack, unreserved),
  );

  const modelOutputTokens = pack.usage.modelOutputTokens - 1;
  await mustReject("gateway-grounded-output-usage", () =>
    assertGroundedOutputUsage({ ...pack, usage: { ...pack.usage, modelOutputTokens } }, rows),
  );
}

export function assertGroundedSynthesis(rows) {
  const details = operations(rows, "search.connected-context.answer-details");
  check(
    details.length === 1 &&
      details[0].synthesisCallCount === 1 &&
      details[0].completedSynthesisCallCount === 1,
    "gateway-grounded-logical-attempt",
  );
}

export async function rejectPhysicalSynthesisCount(rows, physicalAttempts) {
  await mustReject("gateway-grounded-logical-attempt", () =>
    assertGroundedSynthesis(
      rows.map((row) =>
        row.op === "search.connected-context.answer-details"
          ? { ...row, synthesisCallCount: physicalAttempts }
          : row,
      ),
    ),
  );
}

async function exerciseRetryTransport(session, proxy, stateDir) {
  for (const fault of [
    { kind: "rate-limit", status: 429 },
    { kind: "unavailable", status: 503 },
    { kind: "reset-before-headers" },
  ])
    await recoveredSend(session, proxy, stateDir, fault);
  await recoveredRegeneration(session, proxy, stateDir);
  await recoveredGrounding(session, proxy, stateDir);
  await refusedSend(session, proxy, stateDir, false);
  await refusedSend(session, proxy, stateDir, true);
  return { status: "passed", negativeControl: "passed", modelSha256: session.modelSha256 };
}

async function runRetryTransport(options, proxy) {
  const env = () => proxy.childEnvironment();
  const session = await activeSession({ ...options, configPath: proxy.configPath, env });
  return withCaseCleanup(
    exerciseRetryTransport(session, proxy, join(options.root, "state")),
    session.stop,
  );
}

export async function retryTransport(options) {
  const proxy = await observedModel(options.configPath, options.root, options.modelCredentials);
  return withCaseCleanup(runRetryTransport(options, proxy), proxy.stop);
}

const toolCases = [
  {
    outcome: "called-unforced",
    ordinary: "call",
    forced: undefined,
    en: /^Tools work: the model called the test tool on its own\./u,
    de: /^Tools funktionieren: Das Modell hat das Testwerkzeug von selbst aufgerufen\./u,
  },
  {
    outcome: "called-only-forced",
    ordinary: "plain",
    forced: "call",
    en: /^Calls a tool only when forced\..*check again\./u,
    de: /^Ruft ein Tool nur auf, wenn der Aufruf erzwungen wird\..*prüfe dann erneut\./u,
  },
  {
    outcome: "forced-refused",
    ordinary: "plain",
    forced: "refuse-force",
    en: /^The model did not call the tool on its own, and the provider refused the forced call .*check again\./u,
    de: /^Das Modell hat das Tool nicht von selbst aufgerufen, und der Anbieter hat den erzwungenen Aufruf abgelehnt .*prüfe erneut\./u,
  },
  {
    outcome: "no-call",
    ordinary: "plain",
    forced: "plain",
    en: /^The model answered in words, also when the call was forced\..*Choose a model/u,
    de: /^Das Modell hat in Worten geantwortet, auch als der Aufruf erzwungen wurde\..*Wähle ein Modell/u,
  },
  {
    outcome: "tools-refused",
    ordinary: "refuse-tools",
    forced: undefined,
    en: /^The endpoint refused the request that offers a tool,.*choose another model\./u,
    de: /^Der Endpunkt hat die Anfrage mit einem Tool abgelehnt,.*wähle ein anderes Modell\./u,
  },
  {
    outcome: "inconclusive",
    ordinary: "busy",
    forced: undefined,
    en: /^Tool calling could not be confirmed:.*Check again in a few minutes\./u,
    de: /^Tool-Aufrufe konnten nicht bestätigt werden:.*Prüfe in ein paar Minuten erneut\./u,
  },
];

const settingsLabels = {
  en: { settings: "Settings", deep: "Check thoroughly (takes longer)" },
  de: { settings: "Einstellungen", deep: "Gründlich prüfen (dauert länger)" },
};

async function readMockInput(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    check(bytes <= 2097152, "settings-fixture-body-too-large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function sendMockJson(reply, status, value) {
  reply.writeHead(status, { "content-type": "application/json" });
  reply.end(JSON.stringify(value));
}

function readinessCompletion(reply, body, message, finishReason = "stop") {
  const envelope = { id: "local-settings-probe", created: 0, model: body.model };
  const choice = { index: 0, finish_reason: finishReason };
  if (body.stream === true) {
    reply.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = {
      ...envelope,
      object: "chat.completion.chunk",
      choices: [{ ...choice, delta: message }],
    };
    reply.end("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n");
    return;
  }
  sendMockJson(reply, 200, {
    ...envelope,
    object: "chat.completion",
    choices: [{ ...choice, message }],
    usage: { prompt_tokens: 60, completion_tokens: 9, total_tokens: 69 },
  });
}

export function toolResponse(reply, body, status, name) {
  switch (status) {
    case "call":
      readinessCompletion(
        reply,
        body,
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "local-probe-call",
              type: "function",
              function: { name, arguments: '{"status":"ok"}' },
            },
          ],
        },
        "tool_calls",
      );
      return;
    case "plain":
      readinessCompletion(reply, body, {
        role: "assistant",
        content: "The readiness check has finished.",
      });
      return;
    case "refuse-force":
      sendMockJson(reply, 400, {
        error: { message: "tool_choice is not allowed in thinking mode" },
      });
      return;
    case "refuse-tools":
      sendMockJson(reply, 400, { error: { message: "tools are not supported" } });
      return;
    case "busy":
      sendMockJson(reply, 503, {
        error: { message: "Synthetic provider temporarily unavailable" },
      });
      return;
    default:
      sendMockJson(reply, 400, { error: { message: "Unexpected readiness fixture branch" } });
  }
}

async function modelProbe(request, reply, scenario) {
  const body = await readMockInput(request);
  const name = body.tools?.find(({ function: tool }) => tool?.name === "report_readiness")?.function
    .name;
  if (!name) {
    readinessCompletion(reply, body, { role: "assistant", content: '{"status":"ok"}' });
    return;
  }
  const forced = body.tool_choice !== undefined;
  check(!forced || body.tool_choice.function?.name === name, "settings-forced-tool-target");
  scenario.calls.push({ forced, includeUsage: body.stream_options?.include_usage === true });
  toolResponse(reply, body, forced ? scenario.fixture.forced : scenario.fixture.ordinary, name);
}

function mockToolOutcomes() {
  let scenario;
  return {
    arm(fixture) {
      scenario = { fixture, calls: [] };
      return scenario.calls;
    },
    intercept(request, reply) {
      if (!scenario) return false;
      void modelProbe(request, reply, scenario).catch(() => {
        if (reply.headersSent) reply.destroy();
        else sendMockJson(reply, 400, { error: { message: "Invalid readiness fixture request" } });
      });
      return true;
    },
  };
}

async function localizedSettings(page, lang) {
  const seed = await page.addInitScript(
    (locale) => globalThis.localStorage.setItem("keiko.locale", locale),
    lang,
  );
  try {
    await page.goto("/");
  } finally {
    await seed.dispose();
  }
  await expect(page.locator("html")).toHaveAttribute("data-locale", lang);
  await page.getByRole("button", { name: settingsLabels[lang].settings, exact: true }).click();
}

async function checkTools(page, modelId, lang) {
  await page.getByTestId("model-menu-" + modelId).click();
  return captureAction({ page }, "/api/gateway/readiness", () =>
    page.getByRole("menuitem", { name: settingsLabels[lang].deep, exact: true }).click(),
  );
}

function toolAttempts(fixture) {
  const expected = [{ forced: false, includeUsage: true }];
  if (fixture.ordinary === "refuse-tools") expected.push({ forced: false, includeUsage: false });
  if (fixture.forced !== undefined) expected.push({ forced: true, includeUsage: true });
  if (fixture.forced === "refuse-force") expected.push({ forced: true, includeUsage: false });
  return expected;
}

export function assertToolVerdict(fixture, probe, calls, { sentence, details, lang }) {
  check(isDeepStrictEqual(calls, toolAttempts(fixture)), "settings-tool-probe-order");
  check(probe?.toolCallingOutcome === fixture.outcome, "settings-tool-verdict");
  check(fixture[lang].test(sentence), "settings-tool-verdict-copy");
  check(
    typeof probe.evidence === "string" &&
      probe.evidence.length > 0 &&
      !details.includes(probe.evidence),
    "settings-tool-server-evidence",
  );
  check(
    lang !== "de" || !/\b(Sie|Ihr|Ihre|Ihren|Ihrer|Ihrem|Ihnen)\b/u.test(sentence),
    "settings-tool-verdict-register",
  );
}

export async function assertDisplayedToolVerdict(page, provider, mock, stateDir, fixture, lang) {
  const calls = mock.arm(fixture);
  const response = await checkTools(page, provider.modelId, lang);
  check(response.ok(), "settings-tool-readiness-route");
  const report = await response.json();
  const requested = response.request().postDataJSON();
  check(
    report.modelId === provider.modelId &&
      requested.modelId === provider.modelId &&
      requested.options?.includeDeepProbes === true,
    "settings-tool-readiness-selection",
  );
  const probe = report.probes.find(({ name }) => name === "tool_calling");
  const details = page.getByTestId("model-check-" + provider.modelId);
  const sentence = details.getByText(fixture[lang], { exact: false });
  await expect(sentence).toBeVisible();
  const copy = { sentence: await sentence.innerText(), details: await details.innerText(), lang };
  assertToolVerdict(fixture, probe, calls, copy);
  const rows = await observedRows(stateDir, response, "gateway.readiness.completed");
  const [record] = operations(rows, "gateway.readiness.completed");
  check(
    record.trigger === "settings" && record.toolCallingOutcome === fixture.outcome,
    "settings-tool-verdict-evidence",
  );
  const wrong = toolCases.find(({ outcome }) => outcome !== fixture.outcome).outcome;
  await mustReject("settings-tool-verdict", () =>
    assertToolVerdict(fixture, { ...probe, toolCallingOutcome: wrong }, calls, copy),
  );
  await mustReject("settings-tool-verdict-copy", () =>
    assertToolVerdict(fixture, probe, calls, { ...copy, sentence: "" }),
  );
  await mustReject("settings-tool-server-evidence", () =>
    assertToolVerdict(fixture, probe, calls, { ...copy, details: probe.evidence }),
  );
}

async function toolVerdictLanguage(options, lang) {
  const root = join(options.root, lang);
  const stateDir = join(root, "state");
  const mock = mockToolOutcomes();
  const provider = await mockBarrier(root, mock.intercept);
  return withCaseCleanup(checkToolVerdictSession(options, { lang, stateDir, mock, provider }), () =>
    provider.stop(),
  );
}

async function checkToolVerdictSession(options, trial) {
  const { provider, stateDir } = trial;
  const desktop = await startInstalledDesktop({
    ...options,
    stateDir,
    configPath: provider.configPath,
  });
  return withCaseCleanup(checkToolVerdictPage(desktop, options, trial), () => desktop.stop());
}

async function checkToolVerdictPage(desktop, options, { provider, mock, stateDir, lang }) {
  await localizedSettings(desktop.page, lang);
  await assertTheme(desktop.page, options.theme);
  for (const fixture of toolCases)
    await assertDisplayedToolVerdict(desktop.page, provider, mock, stateDir, fixture, lang);
}

export async function toolVerdictCopy(options) {
  for (const lang of ["en", "de"]) await toolVerdictLanguage(options, lang);
  return { status: "passed", negativeControl: "passed" };
}

const waitCases = [
  { name: "named-expiry", value: 8000, timeoutNamed: true, expected: 8000, observeExpiry: true },
  { name: "named-setup-value", value: 30000, timeoutNamed: true, expected: 30000 },
  { name: "named-older-value", value: 120000, timeoutNamed: true, expected: 120000 },
  { name: "setup-default", value: 30000, timeoutNamed: false, expected: 900000 },
  { name: "older-default", value: 120000, timeoutNamed: false, expected: 900000 },
];

function pausedReadiness() {
  const state = { modelId: undefined, claimed: false, arrived: false, cancelled: false };
  return {
    state,
    arm: (modelId) => {
      state.modelId = modelId;
    },
    intercept(request, reply) {
      if (!state.modelId || state.claimed) return false;
      state.claimed = true;
      state.arrivedAt = performance.now();
      reply.once("close", () => {
        state.cancelled = true;
        state.closedAt = performance.now();
      });
      void readMockInput(request)
        .then((body) => {
          check(
            body.model === state.modelId &&
              isDeepStrictEqual(body.messages, [
                { role: "system", content: "You are checking whether a chat endpoint can answer." },
                { role: "user", content: "Reply with exactly: OK" },
              ]),
            "settings-readiness-fixture-attribution",
          );
          state.arrived = true;
        })
        .catch(() =>
          sendMockJson(reply, 400, { error: { message: "Unexpected readiness fixture request" } }),
        );
      return true;
    },
  };
}

function settingsWaitProfile(provider, root, fixture) {
  const config = readJson(provider.configPath);
  check(
    config.providers.length === 1 && config.providers[0].modelId === provider.modelId,
    "settings-wait-fixture-profile",
  );
  const [model] = config.providers;
  model.timeoutMs = fixture.value;
  if (fixture.timeoutNamed) model.timeoutNamed = true;
  else delete model.timeoutNamed;
  const file = join(root, "timeout-profile.json");
  writeFileSync(file, JSON.stringify(config), { flag: "wx", mode: 0o600 });
  return file;
}

export function assertSettingsDeadline(row, timeoutMs) {
  check(
    row?.op === "gateway.readiness.started" &&
      row.correlationId &&
      row.trigger === "settings" &&
      row.chatProbeTimeoutMs === timeoutMs &&
      row.loss === "none" &&
      row.completeness === "complete",
    "settings-readiness-deadline",
  );
}

async function beginWait({ page, stateDir, modelId, pause }, fixture) {
  const model = page.locator("li[data-model-row=" + JSON.stringify(modelId) + "]");
  const previous = new Set(
    operations(logRows(stateDir), "gateway.readiness.started").map(
      ({ correlationId }) => correlationId,
    ),
  );
  pause.arm(modelId);
  const action = model.getByRole("button", { name: "Check again", exact: true });
  await action.click();
  await expect.poll(() => pause.state.arrived).toBe(true);
  await expect(
    model.getByText(/^Checking basic readiness.*the check keeps running/u),
  ).toBeVisible();
  await expect(action).toBeDisabled();
  let started;
  await expect
    .poll(() => {
      started = operations(logRows(stateDir), "gateway.readiness.started").find(
        (row) => row.trigger === "settings" && !previous.has(row.correlationId),
      );
      return started !== undefined;
    })
    .toBe(true);
  assertSettingsDeadline(started, fixture.expected);
  await mustReject("settings-readiness-deadline", () =>
    assertSettingsDeadline(
      {
        ...started,
        chatProbeTimeoutMs: fixture.expected === fixture.value ? 900000 : fixture.value,
      },
      fixture.expected,
    ),
  );
  return started;
}

function readinessResponse(reply) {
  return (
    reply.request().method() === "POST" &&
    new URL(reply.url()).pathname === "/api/gateway/readiness"
  );
}

function assertSettingsElapsed({ arrivedAt, closedAt }, expected, latencyMs) {
  // The provider observes the already-dispatched request after the BFF starts its timer.
  const providerElapsed = closedAt - arrivedAt;
  check(
    providerElapsed >= expected - 250 &&
      providerElapsed <= expected + 1000 &&
      latencyMs >= expected - 1 &&
      latencyMs <= expected + 1000,
    "settings-readiness-elapsed",
  );
}

export async function assertNamedTimeout(session, fixture) {
  const received = session.page.waitForResponse(readinessResponse);
  const [start, reply] = await Promise.all([beginWait(session, fixture), received]);
  check(
    reply.ok() && (await reply.headerValue("X-Keiko-Correlation-Id")) === start.correlationId,
    "settings-readiness-reply",
  );
  const report = await reply.json();
  const chat = report.probes.find(({ name }) => name === "chat");
  check(
    report.modelId === session.modelId &&
      chat?.status === "failed" &&
      typeof chat.warning === "string" &&
      /timed out/iu.test(chat.warning),
    "settings-readiness-no-timeout",
  );
  await expect.poll(() => session.pause.state.cancelled).toBe(true);
  assertSettingsElapsed(session.pause.state, fixture.expected, chat.latencyMs);
  await mustReject("settings-readiness-elapsed", () =>
    assertSettingsElapsed(
      { arrivedAt: session.pause.state.arrivedAt, closedAt: session.pause.state.closedAt + 2000 },
      fixture.expected,
      chat.latencyMs,
    ),
  );
}

async function openIndependentChat(session) {
  const { browser, baseURL, theme, modelId, page, root } = session;
  const projectPath = join(root, "project");
  mkdirSync(projectPath);
  const project = await page.request.post("/api/projects", {
    headers: { "X-Keiko-CSRF": "1" },
    data: { path: projectPath, name: "Readiness wait" },
  });
  check(project.ok(), "settings-wait-project");
  const context = await browserContext(browser, baseURL, { theme });
  try {
    const target = await context.newPage();
    await session.pair(target);
    return {
      context,
      chat: await openChat(
        { context, baseURL, page: target, theme, projectPath, modelId },
        "Readiness wait",
      ),
    };
  } catch (error) {
    await context.close();
    throw error;
  }
}

export async function assertSettingsDisconnect(session, fixture) {
  const { chat, context } = await openIndependentChat(session);
  return withCaseCleanup(observeSettingsDisconnect(session, fixture, chat), () => context.close());
}

async function observeSettingsDisconnect(session, fixture, chat) {
  await beginWait(session, fixture);
  const calls = session.provider.state.count;
  await chat.composer.fill("Give a short answer while the separate Settings check waits.");
  await chat.send.click();
  const saved = await completedReply(chat, 1, "KEIKO_E2E_STREAM_OK");
  check(
    !session.pause.state.cancelled &&
      saved.filter(({ role }) => role === "user").length === 1 &&
      session.provider.state.count === calls + 1,
    "settings-wait-interfered-with-chat",
  );
  await session.page.close();
  await expect.poll(() => session.pause.state.cancelled).toBe(true);
  await chat.composer.fill("Continue the conversation after Settings closed.");
  await chat.send.click();
  await completedReply(chat, 2, "KEIKO_E2E_STREAM_OK");
  check(session.provider.state.count === calls + 2, "settings-cancellation-replayed-a-turn");
}

async function runSettingsWait(options, fixture) {
  const root = join(options.root, fixture.name);
  const stateDir = join(root, "state");
  const pause = pausedReadiness();
  const provider = await mockBarrier(root, pause.intercept);
  return withCaseCleanup(
    checkSettingsWaitSession(options, fixture, { root, stateDir, pause, provider }),
    () => provider.stop(),
  );
}

async function checkSettingsWaitSession(options, fixture, trial) {
  const { root, stateDir, provider } = trial;
  const configPath = settingsWaitProfile(provider, root, fixture);
  const desktop = await startInstalledDesktop({ ...options, stateDir, configPath });
  return withCaseCleanup(checkSettingsWaitPage(desktop, options, fixture, trial), () =>
    desktop.stop(),
  );
}

async function checkSettingsWaitPage(
  desktop,
  options,
  fixture,
  { root, stateDir, provider, pause },
) {
  await desktop.page.goto("/");
  await assertTheme(desktop.page, options.theme);
  await activate(desktop.page, provider.modelId, options.artifact.productVersion);
  const session = {
    ...desktop,
    ...options,
    root,
    stateDir,
    provider,
    pause,
    modelId: provider.modelId,
  };
  if (fixture.observeExpiry) await assertNamedTimeout(session, fixture);
  else await assertSettingsDisconnect(session, fixture);
}

export async function settingsWait(options) {
  for (const fixture of waitCases) await runSettingsWait(options, fixture);
  return { status: "passed", negativeControl: "passed" };
}

const customerEndpoint = "/v1/chat/completions";
const customerMarker = /\bKEIKO_MEMORY_[a-f0-9]{32}\b/gu;
const customerRequestBytes = 2 * 1024 * 1024;
const customerProfileFields = new Set([
  "schemaVersion",
  "provider",
  "baseUrl",
  "modelId",
  "keyHeader",
  "contextWindow",
  "maxOutputTokens",
  "deploymentIdentitySha256",
]);

export function customerLiteLlmTarget(data) {
  check(
    data?.schemaVersion === 1 &&
      data.provider === "litellm" &&
      Object.keys(data).every((key) => customerProfileFields.has(key)) &&
      typeof data.modelId === "string" &&
      /^[a-z0-9][a-z0-9._/-]{0,127}$/iu.test(data.modelId),
    "customer-litellm-profile",
  );
  assertCustomerModelBudget(data);
  const { baseUrl } = data;
  check(typeof baseUrl === "string" && URL.canParse(baseUrl), "customer-litellm-https");
  const origin = new URL(baseUrl);
  assertCustomerOrigin(origin);
  const keyHeader = data.keyHeader ?? "authorization";
  check(["authorization", "x-litellm-key"].includes(keyHeader), "customer-litellm-key-header");
  return { ...data, origin, keyHeader };
}

function assertCustomerModelBudget({ contextWindow, maxOutputTokens, deploymentIdentitySha256 }) {
  check(Number.isSafeInteger(contextWindow) && contextWindow > 0, "customer-litellm-context");
  check(
    Number.isSafeInteger(maxOutputTokens) &&
      maxOutputTokens > 0 &&
      maxOutputTokens <= contextWindow,
    "customer-litellm-output",
  );
  check(/^[a-f0-9]{64}$/u.test(deploymentIdentitySha256), "customer-litellm-deployment");
}

function assertCustomerOrigin(url) {
  check(
    url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname === "/v1" &&
      url.hostname.includes(".") &&
      isIP(url.hostname) === 0 &&
      !/(?:^|\.)localhost\.?$/iu.test(url.hostname),
    "customer-litellm-https",
  );
}

function remoteCredential(profile, credentials) {
  const token = profile.modelId.replace(/[^A-Z0-9_]/giu, "_").toUpperCase();
  const name = "KEIKO_MODEL_" + token + "_API_KEY";
  const value = credentials?.[name];
  check(
    typeof value === "string" && /^[!-~]{1,2048}$/u.test(value),
    "workbench-memory-skip-remote-credential",
  );
  return { name, value };
}

function loadCustomerProfile(path, credentials) {
  const text = readOwnerPrivateFile(path, { maxBytes: 65536 });
  check(text, "customer-litellm-profile-missing");
  const profile = customerLiteLlmTarget(
    parsePrivateLabConfig(text, "customer-litellm-profile-json"),
  );
  const credential = remoteCredential(profile, credentials);
  check(!text.includes(credential.value), "customer-litellm-credential-on-disk");
  check(process.env.NODE_TLS_REJECT_UNAUTHORIZED !== "0", "customer-litellm-tls-required");
  return { profile, credential };
}

function customerLabConfig(profile, origin) {
  const { modelId, deploymentIdentitySha256, contextWindow, maxOutputTokens } = profile;
  return {
    providers: [{ modelId, baseUrl: origin + "/v1", deploymentIdentitySha256 }],
    capabilities: [
      {
        id: modelId,
        kind: "chat",
        contextWindow,
        maxOutputTokens,
        toolCalling: true,
        structuredOutput: true,
        streaming: true,
        supportsImageInput: false,
        supportsDocumentInput: true,
        workflowEligible: true,
      },
    ],
  };
}

function customerRequestAuthorized(request, token) {
  const expected = Buffer.from("Bearer " + token, "utf8");
  const actual = Buffer.from(request.headers.authorization ?? "", "utf8");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function readCustomerModelBody(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    check(bytes <= customerRequestBytes, "customer-litellm-request-bound");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function observeCustomerRequest(witnesses, body) {
  const entry = {
    markers: new Set(body.match(customerMarker) ?? []),
    tlsVerified: false,
    originMatched: false,
    modelMatched: false,
    complete: false,
  };
  witnesses.push(entry);
  return entry;
}

function outlet(reply, status) {
  reply.writeHead(status, { "content-type": "application/json" });
  reply.end(JSON.stringify({ error: { code: "CUSTOMER_LAB_RELAY_REFUSED" } }));
}

async function customerRemoteReply(relay, body, signal, observed) {
  const { profile, credential, gatewayFetch, log } = relay;
  const target = new URL(customerEndpoint, profile.origin);
  const response = await gatewayFetch(target.href, {
    method: "POST",
    signal,
    singleAttempt: true,
    egress: { denyLoopback: true, allowPrivateNetwork: true },
    prepareHeaders: () =>
      new globalThis.Headers({
        [profile.keyHeader]: "Bearer " + credential.value,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      }),
    prepareAttemptBody: () => body,
    log,
    logContext: { correlationId: undefined },
  });
  observed.tlsVerified = true;
  observed.originMatched = !response.redirected && target.origin === profile.origin.origin;
  return response;
}

export function assertCustomerLiteLlmReply(response, expected) {
  const call = response.headers.get("x-litellm-call-id");
  const model = response.headers.get("x-litellm-model-id");
  check(
    response.status === 200 &&
      !response.redirected &&
      /^[a-z0-9-]{8,128}$/iu.test(call ?? "") &&
      /^[a-z0-9._-]{8,128}$/iu.test(model ?? "") &&
      createHash("sha256").update(model).digest("hex") === expected,
    "customer-litellm-response-identity",
  );
}

async function forwardCustomerResponse(reply, response, relay, observed) {
  const contentType = response.headers.get("content-type");
  try {
    assertCustomerLiteLlmReply(response, relay.profile.deploymentIdentitySha256);
    const changed = new globalThis.Response(null, {
      status: response.status,
      headers: response.headers,
    });
    changed.headers.delete("x-litellm-model-id");
    await mustReject("customer-litellm-response-identity", () =>
      assertCustomerLiteLlmReply(changed, relay.profile.deploymentIdentitySha256),
    );
    check(
      response.body && /^(?:application\/json|text\/event-stream)(?:;|$)/iu.test(contentType ?? ""),
      "customer-litellm-response-content",
    );
  } catch (error) {
    await response.body?.cancel();
    throw error;
  }
  observed.modelMatched = true;
  reply.writeHead(response.status, { "content-type": contentType });
  await pipeline(Readable.fromWeb(response.body), reply);
  observed.complete = true;
}

async function serveCustomerRelay(relay, request, reply) {
  if (
    request.method !== "POST" ||
    request.url !== customerEndpoint ||
    !customerRequestAuthorized(request, relay.localKey)
  ) {
    outlet(reply, 403);
    return;
  }
  const controller = new globalThis.AbortController();
  const abort = () => controller.abort();
  reply.once("close", abort);
  try {
    const body = await readCustomerModelBody(request);
    const observed = observeCustomerRequest(relay.witnesses, body);
    check(JSON.parse(body)?.model === relay.profile.modelId, "customer-litellm-model-selection");
    const response = await customerRemoteReply(relay, body, controller.signal, observed);
    await forwardCustomerResponse(reply, response, relay, observed);
  } finally {
    reply.off("close", abort);
  }
}

function customerRelayResult(witnesses, { after, runMarker }) {
  check(
    Number.isSafeInteger(after) && after >= 0 && after <= witnesses.length,
    "customer-litellm-observation-offset",
  );
  const calls = witnesses.slice(after).filter(({ markers }) => markers.has(runMarker));
  return {
    requests: calls.length,
    responses: calls.filter(({ complete }) => complete).length,
    tlsVerified: calls.length > 0 && calls.every(({ tlsVerified }) => tlsVerified),
    originMatched: calls.length > 0 && calls.every(({ originMatched }) => originMatched),
    modelMatched: calls.length > 0 && calls.every(({ modelMatched }) => modelMatched),
  };
}

async function closeCustomerRelay(server) {
  if (!server.listening) return;
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closed;
}

export function pinRemoteLiteLlmProfile(path, credentials) {
  const selection = loadCustomerProfile(path, credentials);
  return ({ stateDir }) => remoteLiteLlmProfile(selection, stateDir);
}

async function remoteLiteLlmProfile(selection, stateDir) {
  const [{ gatewayFetch }, { nullModelGatewayLogSink: log }] = await Promise.all([
    importBuilt("keiko-model-gateway", "http.js"),
    importBuilt("keiko-model-gateway", "observability.js"),
  ]);
  const { profile, credential } = selection;
  const localKey = randomBytes(32).toString("hex");
  holdDiagnosticSecret(localKey);
  const witnesses = [];
  const relay = { ...selection, localKey, witnesses, gatewayFetch, log };
  const server = createServer((request, reply) => {
    void serveCustomerRelay(relay, request, reply).catch(() => {
      if (reply.headersSent) reply.destroy();
      else outlet(reply, 502);
    });
  });
  try {
    await once(server.listen(0, "127.0.0.1"), "listening");
    const origin = "http://127.0.0.1:" + String(server.address().port);
    const configPath = join(stateDir, "customer-litellm.json");
    const config = JSON.stringify(customerLabConfig(profile, origin));
    check(
      !config.includes(localKey) && !config.includes(credential.value),
      "customer-litellm-credential-on-disk",
    );
    writeFileSync(configPath, config, { flag: "wx", mode: 0o600 });
    return {
      provider: "litellm",
      transport: "observed-tls-relay",
      origin: profile.origin.origin,
      modelId: profile.modelId,
      modelSha256: profile.deploymentIdentitySha256,
      configPath,
      environment: () => ({ [credential.name]: localKey }),
      checkpoint: () => witnesses.length,
      observe: (query) => customerRelayResult(witnesses, query),
      close: () => closeCustomerRelay(server),
    };
  } catch (error) {
    await closeCustomerRelay(server);
    throw error;
  }
}
