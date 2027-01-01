import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { URL, URLSearchParams } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  TEST_QUALITY_JUDGE_RESPONSE_SCHEMA,
  TEST_QUALITY_RUBRIC_DIMENSIONS,
} from "@oscharko-dev/keiko-contracts/runtime/qualityIntelligence/index";
import { expect } from "@playwright/test";
import {
  createDefaultChatCapability,
  toolCallingConfigurationFingerprint,
} from "@oscharko-dev/keiko-model-gateway";
import {
  activateWindow,
  clickWindowChromeButton,
} from "../../../../tests/e2e/support/window-chrome.ts";
import { assertTheme } from "../desktop/chat.mjs";
import { startInstalledDesktop } from "../desktop/installed-desktop.mjs";
import { check, mustReject, withCaseCleanup } from "../desktop/proof.mjs";
import { logRows } from "../chat/draft-evidence.mjs";
import { waitForChatTurn } from "../chat/turn-answer.mjs";
import { localProfile, resumeChat, activate, completedReply } from "../chat/session.mjs";
import { holdDiagnosticSecret } from "../qualification/installed.mjs";
import {
  chooseCodingRepository,
  expectWorkbenchReadiness,
  registerCodingRepository,
} from "../workbench/repository.mjs";
import { deactivateAndRestart } from "./lifetime.mjs";
import { loopbackConnectFixture, loopbackTlsIdentity, mockBarrier } from "./mock-barrier.mjs";
import {
  matchesWorkbenchModelProfile,
  waitForWorkbenchModelProfile,
  workbenchModelProfilePath,
} from "./picker.mjs";
import { toolResponse } from "./transport.mjs";

const headers = { "X-Keiko-CSRF": "1" };
const pending = "Pending receipt";
const workbenchDraft = "Keep the unsent checkout review.";

async function emptyChat(session) {
  const { page, projectPath, modelId } = session;
  mkdirSync(projectPath);
  const added = await page.request.post("/api/projects", {
    headers,
    data: { path: projectPath, name: "Model checks" },
  });
  check(added.ok(), "unverified-project");
  const opened = await page.request.post("/api/desktop/chats", {
    headers,
    data: { modelId, projectPath, title: "Pending activation" },
  });
  check(opened.status() === 201, "empty-chat-refused");
  const { chat, messages } = await opened.json();
  check(messages.length === 0 && chat.selectedModel === modelId, "unverified-binding");
  return resumeChat(session, chat);
}

export async function assertRefusal(response) {
  check(
    response.status() === 400 &&
      (await response.json()).error.code === "CONVERSATION_MODEL_NOT_READY",
    "unverified-dispatch",
  );
}

export async function rejectAdmission(response) {
  await mustReject("unverified-dispatch", () => assertRefusal(response));
}

export function assertPassiveWorkbenchProfile(profile, reason) {
  check(profile?.status !== "available", "passive-model-admitted");
  check(profile?.status === "unavailable", "passive-workbench-profile");
  const observed = ["conversation-not-ready", "no-tool-calling"].includes(profile.reason)
    ? profile.reason
    : "other";
  check(observed === reason, "passive-workbench-refusal-reason", {
    cause: new Error(`Workbench profile reason: ${observed}`),
  });
}

async function passiveWorkbench(session, expectedReason = "conversation-not-ready") {
  const page = await session.context.newPage();
  return withCaseCleanup(checkPassiveWorkbench(page, session, expectedReason), () => page.close());
}

async function checkPassiveWorkbench(page, session, expectedReason) {
  await page.goto("/");
  const [response] = await Promise.all([
    page.waitForResponse((item) => {
      const url = new URL(item.url());
      return (
        url.origin === session.baseURL &&
        url.pathname === workbenchModelProfilePath &&
        item.request().method() === "GET"
      );
    }),
    page.getByRole("button", { name: "Coding Workbench", exact: true }).click(),
  ]);
  await expect(page.getByRole("heading", { name: "Coding Workbench", exact: true })).toBeVisible();
  const url = new URL(response.url());
  check(url.searchParams.get("check") === "use", "active-workbench-query");
  check(response.status() === 200, "passive-workbench-profile-http", {
    cause: new Error(`Workbench profile HTTP ${response.status()}`),
  });
  const profile = await response.json();
  assertPassiveWorkbenchProfile(profile, expectedReason);
  await mustReject("passive-model-admitted", () =>
    assertPassiveWorkbenchProfile({ ...profile, status: "available" }, expectedReason),
  );
  await assertUnavailableStart(
    page,
    session.modelId,
    realpathSync(session.projectPath),
    expectedReason,
  );
}

async function assertUnavailableStart(page, modelId, repository, reason) {
  const frame = page.locator('section[aria-label="Coding Workbench"][data-state]');
  const instructions = frame.getByLabel("Task instructions", { exact: true });
  const start = frame.getByRole("button", { name: "Start coding run", exact: true });
  if ((await instructions.count()) === 0) {
    await chooseCodingRepository(frame, repository);
  }
  const [saved] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === "PUT" &&
        new URL(response.url()).pathname.startsWith("/api/coding-workbench/drafts/"),
    ),
    instructions.fill(workbenchDraft),
  ]);
  check(saved.ok(), "unverified-workbench-draft");
  await expect(start).toBeDisabled();
  await expect(frame).toHaveAttribute("data-state", "idle");
  await assertWorkbenchActivationHint(frame, modelId, reason);
  await page.reload();
  await expect(instructions).toHaveValue(workbenchDraft);
  await expect(start).toBeDisabled();
  await assertWorkbenchActivationHint(frame, modelId, reason);
}

async function assertWorkbenchActivationHint(frame, modelId, reason) {
  const hint = frame.getByTestId("coding-workbench-setup-hint");
  const status = hint;
  await expect(status.getByText("Activate a model to get started", { exact: true })).toBeVisible();
  if (reason === "conversation-not-ready") {
    await expect(status).toContainText(modelId + " is not activated yet in this session.");
    await expect(
      hint.getByRole("button", { name: "Activate " + modelId, exact: true }),
    ).toBeEnabled();
  } else {
    await expect(hint.getByRole("button", { name: "Activate a model", exact: true })).toBeEnabled();
  }
}

async function staleDraft(session, chat) {
  const { modelId, projectPath } = session;
  const picker = chat.region.locator('.cmp-model [aria-haspopup="listbox"]');
  await expect(picker).toContainText("No conversation-eligible model");
  await chat.composer.fill(pending);
  await expect(chat.send).toBeDisabled();
  const data = { chatId: chat.chat.id, modelId, projectPath, content: pending };
  await assertRefusal(await chat.page.request.post("/api/desktop/chat", { headers, data }));
  await passiveWorkbench(session);
  await expect(chat.composer).toHaveText(pending);
  check((await chat.messages()).length === 0, "refused-message-stored");
}

async function activateAndReply(session, chat, artifact) {
  await session.page.goto("/");
  await activate(session.page, session.modelId, artifact.productVersion);
  await chat.page.reload();
  await expect(chat.composer).toHaveText(pending);
  await chat.composer.fill("Return only the word ACTIVE.");
  const [accepted] = await Promise.all([
    waitForChatTurn(chat.page, (request) => request.url().endsWith("/api/desktop/chat/stream")),
    chat.send.click(),
  ]);
  check(accepted.ok(), "activated-send-failed");
  await rejectAdmission(accepted);
  const messages = await completedReply(chat, 1, "ACTIVE");
  const replies = messages.filter((row) => row.role === "assistant");
  check(replies.length === 1 && replies[0].content.trim() === "ACTIVE", "activated-history");
  const streamCorrelation = await accepted.headerValue("X-Keiko-Correlation-Id");
  check(streamCorrelation, "missing-activated-stream");
  return { reply: replies[0], streamCorrelation };
}

async function staleRegeneration(session, chat, reply, artifact) {
  const { modelId, projectPath } = session;
  await chat.page.close();
  await session.page.bringToFront();
  await deactivateAndRestart(session, artifact);
  const data = { chatId: chat.chat.id, modelId, projectPath, assistantMessageId: reply.id };
  await assertRefusal(
    await session.page.request.post("/api/desktop/chat/regenerate", { headers, data }),
  );
  const restored = await resumeChat(session, chat.chat);
  return withCaseCleanup(checkRestoredRegeneration(restored, reply), () => restored.page.close());
}

async function checkRestoredRegeneration(restored, reply) {
  await expect(restored.region.locator('[data-role="assistant"]')).toHaveText(/ACTIVE/u);
  const saved = (await restored.messages()).filter((item) => item.role === "assistant");
  check(
    saved.length === 1 && saved[0].id === reply.id && saved[0].content === reply.content,
    "regenerated-while-inactive",
  );
}

export function assertPassive(rows, streamCorrelation) {
  const evidence = [
    "chat.creation.opened",
    "chat.send.rejected",
    "gateway.readiness.started",
    "gateway.stream.started",
    "chat.regeneration.rejected",
  ];
  const events = rows.filter((row) => evidence.includes(row.op));
  check(
    events.length === evidence.length && events.every((row, index) => row.op === evidence[index]),
    "unexpected-verification",
  );
  check(
    events.every(
      (row) => row.correlationId && row.loss === "none" && row.completeness === "complete",
    ),
    "unverified-loss",
  );
  check(
    events[2].trigger === "settings" && events[0].readinessObservation === "unobserved",
    "unexpected-activation",
  );
  check(events[3].correlationId === streamCorrelation, "unexpected-stream-correlation");
  check(
    rows.every(
      (row) => row.op !== "gateway.chat.started" || row.correlationId === events[2].correlationId,
    ),
    "unexpected-verification",
  );
  check(
    events[1].errorKind === "unavailable" && events[4].errorKind === "unavailable",
    "missing-model-refusal",
  );
}

async function exercisePassiveModel(options) {
  const profile = localProfile(options.configPath);
  const stateDir = join(options.root, "state");
  const desktop = await startInstalledDesktop({ ...options, stateDir });
  const dispatch = await withCaseCleanup(checkPassiveSession(desktop, profile, options), () =>
    desktop.stop(),
  );
  const lines = logRows(stateDir);
  assertPassive(lines, dispatch.streamCorrelation);
  await mustReject("unexpected-verification", () =>
    assertPassive([...lines, ...lines], dispatch.streamCorrelation),
  );
  return profile.modelSha256;
}

async function checkPassiveSession(desktop, profile, options) {
  const session = {
    ...desktop,
    ...profile,
    theme: options.theme,
    projectPath: join(options.root, "project"),
  };
  const chat = await emptyChat(session);
  await staleDraft(session, chat);
  const dispatch = await activateAndReply(session, chat, options.artifact);
  await staleRegeneration(session, chat, dispatch.reply, options.artifact);
  return dispatch;
}

async function submitNewChat(page, title) {
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New Chat window" });
  await dialog.getByPlaceholder("Name this conversation", { exact: true }).fill(title);
  const [response] = await Promise.all([
    page.waitForResponse(
      (item) => item.request().method() === "POST" && item.url().endsWith("/api/desktop/chats"),
    ),
    dialog.getByRole("button", { name: "Open Chat", exact: true }).click(),
  ]);
  return response;
}

export async function openEmptyChat(page, provider, failed = false) {
  const before = provider.state.count;
  const title = failed ? "Failed readiness" : "Pending readiness";
  const reply = await submitNewChat(page, title);
  check(reply.status() === 201, "empty-chat-creation-status");
  const { chat, messages } = await reply.json();
  const correlation = await reply.headerValue("X-Keiko-Correlation-Id");
  check(
    chat.id &&
      chat.title === title &&
      chat.selectedModel === provider.modelId &&
      messages.length === 0 &&
      correlation,
    "empty-chat-creation-identity",
  );
  const region = page.getByRole("region", { name: "Chat — " + chat.title });
  await expect(region.getByRole("textbox", { name: "Chat message" })).toBeVisible();
  await expect(region.getByRole("button", { name: "Send message", exact: true })).toBeDisabled();
  const hint = region.getByTestId("chat-setup-hint");
  if (failed) {
    await expect(region.getByRole("alert")).toHaveText(
      "No conversation model is currently available. Check gateway and model status in Settings.",
    );
  } else {
    await expect(hint.getByRole("button", { name: "Activate a model", exact: true })).toBeVisible();
  }
  return { id: chat.id, before, after: provider.state.count, correlation, region, hint };
}

async function checkReadiness(page, model, action) {
  const [reply] = await Promise.all([
    page.waitForResponse(
      (item) => item.request().method() === "POST" && item.url().endsWith("/api/gateway/readiness"),
    ),
    model.getByRole("button", { name: action, exact: true }).click(),
  ]);
  check(reply.ok(), "empty-chat-activation-route");
  return reply.json();
}

async function failedActivation(page, chat, provider, fault) {
  await chat.hint.getByRole("button", { name: "Activate a model", exact: true }).click();
  const settings = page.getByRole("region", { name: /^Settings/u });
  await expect(settings.getByRole("heading", { name: "Models", exact: true })).toBeVisible();
  const model = settings.locator("li[data-model-row=" + JSON.stringify(provider.modelId) + "]");
  const status = model.getByTestId("model-status-" + provider.modelId);
  const initial = provider.state.count;
  const activation = await checkReadiness(page, model, "Activate");
  check(
    activation.modelId === provider.modelId &&
      activation.probes.some(({ name, status: state }) => name === "chat" && state === "passed"),
    "empty-chat-activation-positive",
  );
  await expect(status).toHaveText(/^Active/u);
  const activated = provider.state.count;
  check(activated > initial, "empty-chat-activation-not-dispatched");
  fault.arm();
  const report = await checkReadiness(page, model, "Check again");
  check(
    report.modelId === provider.modelId &&
      report.overallStatus === "failed" &&
      report.probes.some(
        ({ name, status: state, evidence }) =>
          name === "chat" &&
          state === "failed" &&
          evidence === "Basic chat endpoint returned HTTP 401.",
      ),
    "empty-chat-probe-has-no-failure",
  );
  check(provider.state.count === activated + 1, "empty-chat-failed-probe-count");
  await expect(status).toHaveText("Check failed");
  await clickWindowChromeButton(settings, "Close Settings window");
  await clickWindowChromeButton(chat.region, "Close Chat window");
}

export function assertEmptyOpen(samples, rows) {
  check(samples.length === 2 && samples[0].id !== samples[1].id, "empty-chat-distinct-ids");
  for (const [index, readiness] of ["unobserved", "not-ready"].entries()) {
    const sample = samples[index];
    check(
      sample.after === sample.before && (index === 0 ? sample.before === 0 : sample.before > 0),
      "empty-chat-started-model",
    );
    const evidence = rows.filter(
      (row) => row.op === "chat.creation.opened" && row.correlationId === sample.correlation,
    );
    check(
      evidence.length === 1 &&
        evidence[0].readinessObservation === readiness &&
        evidence[0].loss === "none" &&
        evidence[0].completeness === "complete",
      "empty-chat-readiness-observation",
    );
  }
}

function refuseActivation() {
  let enabled = false;
  return {
    arm: () => {
      enabled = true;
    },
    intercept(request, reply) {
      if (!enabled) return false;
      request.resume();
      reply.writeHead(401, { "content-type": "application/json" });
      reply.end(JSON.stringify({ error: { message: "Disposable readiness refusal" } }));
      return true;
    },
  };
}

export async function exerciseEmptyChat(options) {
  const root = join(options.root, "open-empty-chat");
  const stateDir = join(root, "state");
  const fault = refuseActivation();
  const provider = await mockBarrier(root, fault.intercept);
  await withCaseCleanup(checkEmptyChatSession(options, { provider, stateDir, fault }), () =>
    provider.stop(),
  );
  return { status: "passed", negativeControl: "passed" };
}

async function checkEmptyChatSession(options, trial) {
  const { provider, stateDir } = trial;
  const desktop = await startInstalledDesktop({
    ...options,
    configPath: provider.configPath,
    stateDir,
    env: undefined,
  });
  return withCaseCleanup(checkEmptyChatPage(desktop, options, trial), () => desktop.stop());
}

async function checkEmptyChatPage(desktop, options, { provider, stateDir, fault }) {
  await desktop.page.goto("/");
  await assertTheme(desktop.page, options.theme);
  const unknown = await openEmptyChat(desktop.page, provider);
  await failedActivation(desktop.page, unknown, provider, fault);
  const failed = await openEmptyChat(desktop.page, provider, true);
  const samples = [unknown, failed];
  await expect
    .poll(
      () =>
        logRows(stateDir).filter(
          (row) =>
            row.op === "chat.creation.opened" &&
            samples.some(({ correlation }) => correlation === row.correlationId),
        ).length,
    )
    .toBe(2);
  const rows = logRows(stateDir);
  assertEmptyOpen(samples, rows);
  await mustReject("empty-chat-started-model", () =>
    assertEmptyOpen([unknown, { ...failed, after: failed.after + 1 }], rows),
  );
  await mustReject("empty-chat-readiness-observation", () =>
    assertEmptyOpen(
      samples,
      rows.filter((row) => row.correlationId !== failed.correlation),
    ),
  );
}

export async function unverified(options) {
  const modelSha256 = await exercisePassiveModel(options);
  await exerciseEmptyChat(options);
  return { status: "passed", negativeControl: "passed", modelSha256 };
}

const SETUP_DEFAULT = "lab-setup-default";
const SETUP_PEER = "lab-setup-peer";
const SETUP_EMBEDDING = "lab-setup-embedding";
const SETUP_REJECTED = "lab-setup-rejected";
const SETUP_LISTED_ONLY = "lab-00-listed-only";
const WILDCARD = "lab-provider/*";
const SETUP_FORMAT = "quality_intelligence_test_quality_judge";
const READINESS_TOOL = "report_readiness";
const EMBEDDING_PROBE = "Keiko embedding setup probe";
const READINESS_PARAMETERS = {
  type: "object",
  additionalProperties: false,
  properties: { status: { type: "string", enum: ["ok"] } },
  required: ["status"],
};
const SETUP_ROUTE = "/api/gateway/setup";
const TURN_PREFIX = "Disposable gateway receipt ";
const FIRST_CHAT = "First gateway conversation";
const DEFAULT_CHAT = { id: SETUP_DEFAULT, mode: "chat", context_window: 16_384 };
const PEER_CHAT = { id: SETUP_PEER, mode: "chat", context_window: 16_384 };
const ORIGINAL_MODELS = [DEFAULT_CHAT, PEER_CHAT, { id: SETUP_EMBEDDING, mode: "embedding" }];
const MIXED_MODELS = [
  { id: SETUP_REJECTED, mode: "chat" },
  DEFAULT_CHAT,
  PEER_CHAT,
  { id: WILDCARD, mode: "chat" },
];
const NAMED_MODELS = [SETUP_DEFAULT, SETUP_PEER];
const NAMED_DEPLOYMENTS = [...NAMED_MODELS, SETUP_EMBEDDING];
const NAMED_PROBES = ["basic", "format", "tool"];
const discoveryCompletionDeadlineMs = 120_000;
const completionObservationMarginMs = 2_000;
const setupDeadlineCodes = new Map([
  ["timeout", "GATEWAY_CALLER_DEADLINE"],
  ["cancelled", "GATEWAY_CANCELLED"],
]);

function sendJson(reply, status, body) {
  reply.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

async function setupGatewayBody(request) {
  let text = "";
  for await (const chunk of request) {
    text += chunk;
    check(text.length <= 1_000_000, "setup-fixture-body-bound");
  }
  return JSON.parse(text);
}

function scriptedCompletion(reply, body, text) {
  const { model, stream } = body;
  const usage = { prompt_tokens: 32, completion_tokens: 4, total_tokens: 36 };
  const base = { id: "chatcmpl-release-lab-setup", model, created: 0 };
  if (!stream) {
    sendJson(reply, 200, {
      ...base,
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage,
    });
    return;
  }
  const chunk = { ...base, object: "chat.completion.chunk" };
  reply.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
  for (const delta of [{ role: "assistant" }, { content: text }]) {
    reply.write(
      `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
    );
  }
  reply.end(
    `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage })}\n\ndata: [DONE]\n\n`,
  );
}

function fixtureAnswer(model) {
  return `Verified receipt from ${model}.`;
}

function inferenceKind(body, path) {
  if (path.endsWith("/embeddings")) return "embedding";
  const lastUser = body.messages?.findLast(({ role }) => role === "user")?.content;
  return typeof lastUser === "string" && lastUser.startsWith(TURN_PREFIX) ? "turn" : "probe";
}

function requestedSetupFormat(format) {
  return (
    format?.type === "json_schema" &&
    format.json_schema?.name === SETUP_FORMAT &&
    format.json_schema.strict === true &&
    isDeepStrictEqual(format.json_schema.schema, TEST_QUALITY_JUDGE_RESPONSE_SCHEMA)
  );
}

function requestedReadinessTool({ tools, tool_choice: choice }) {
  if (!Array.isArray(tools) || tools.length !== 1) return false;
  const [tool] = tools;
  return (
    choice === undefined &&
    tool?.type === "function" &&
    tool.function?.name === READINESS_TOOL &&
    isDeepStrictEqual(tool.function.parameters, READINESS_PARAMETERS)
  );
}

function namedProbeKind(body) {
  if (body.response_format !== undefined)
    return requestedSetupFormat(body.response_format) ? "format" : "other";
  if (body.tools !== undefined) return requestedReadinessTool(body) ? "tool" : "other";
  const prompt = body.messages?.findLast(({ role }) => role === "user")?.content;
  return prompt === "Reply with exactly: OK" ? "basic" : "other";
}

function namedSetupInference(reply, body, call) {
  if (call.kind === "embedding") {
    if (body.input === EMBEDDING_PROBE) call.probe = "setup-embedding";
    return false;
  }
  call.probe = namedProbeKind(body);
  switch (call.probe) {
    case "basic":
      return false;
    case "format":
      scriptedCompletion(
        reply,
        body,
        JSON.stringify({
          dimensions: TEST_QUALITY_RUBRIC_DIMENSIONS.map((name) => ({
            name,
            score: 2,
            rationale: "Synthetic schema receipt.",
          })),
          overallRationale: "The disposable provider returned the requested shape.",
        }),
      );
      return true;
    case "tool":
      toolResponse(reply, body, "call", READINESS_TOOL);
      return true;
    default:
      sendJson(reply, 400, { error: { message: "Unexpected named deployment probe" } });
      return true;
  }
}

function respondInference(state, request, reply, body, path) {
  const kind = inferenceKind(body, path);
  check(
    state.listed.some(({ id }) => id === body.model),
    "setup-fixture-unknown-model",
  );
  const call = { kind, model: body.model, path };
  state.calls.push(call);
  if (state.onInference?.(reply, body, call)) return;
  if (state.fault === "disconnected") {
    request.socket.destroy();
    return;
  }
  if (body.model === SETUP_REJECTED) {
    sendJson(reply, 400, {
      error: { code: "model_not_supported", message: "Fixture model rejected" },
    });
    return;
  }
  if (state.fault === "overloaded" && body.model === SETUP_DEFAULT) {
    sendJson(reply, 503, { error: { code: "overloaded", message: "Fixture gateway busy" } });
    return;
  }
  if (kind === "embedding") {
    const input = Array.isArray(body.input) ? body.input : [body.input];
    const data = input.map((_text, index) => ({
      index,
      object: "embedding",
      embedding: [0.25, 0.75],
    }));
    sendJson(reply, 200, {
      object: "list",
      model: body.model,
      data,
      usage: { prompt_tokens: 8, total_tokens: 8 },
    });
    return;
  }
  scriptedCompletion(reply, body, kind === "turn" ? fixtureAnswer(body.model) : "OK");
}

async function scriptedSetupRequest(state, request, reply) {
  const path = request.url;
  if (request.headers.authorization !== `Bearer ${state.token}`) {
    state.credentialRejections++;
    request.resume();
    sendJson(reply, 401, { error: { message: "Fixture credential rejected" } });
    return;
  }
  if (request.method === "GET") {
    state.calls.push({ kind: "metadata", path });
    if (["/models", "/v1/models"].includes(path)) {
      sendJson(reply, 200, { object: "list", data: state.listed });
      return;
    }
    reply.writeHead(404).end();
    return;
  }
  const inferencePath = /^\/(?:v1\/)?(?:chat\/completions|embeddings)$/u;
  if (request.method === "POST" && inferencePath.test(path)) {
    respondInference(state, request, reply, await setupGatewayBody(request), path);
    return;
  }
  state.unexpectedRequests++;
  request.resume();
  reply.writeHead(404).end();
}

// Every request is local, scripted and counted. The token exists only in this process, the UI
// entry action and the installed product's own credential store. Request bodies are discarded.
async function startScriptedSetupGateway(listed, onInference, tlsIdentity) {
  const token = randomBytes(24).toString("hex");
  holdDiagnosticSecret(token);
  const state = {
    token,
    listed,
    onInference,
    calls: [],
    setupIds: [],
    credentialRejections: 0,
    unexpectedRequests: 0,
    faults: 0,
    tlsRequests: [],
    proxyPeers: undefined,
  };
  const serve = (request, reply) => {
    if (tlsIdentity)
      state.tlsRequests.push(state.proxyPeers?.has(request.socket.remotePort) === true);
    void scriptedSetupRequest(state, request, reply).catch(() => {
      state.faults++;
      reply.destroy();
    });
  };
  const server = tlsIdentity ? createTlsServer(tlsIdentity, serve) : createServer(serve);
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  return {
    state,
    origin: `${tlsIdentity ? "https" : "http"}://127.0.0.1:${String(server.address().port)}`,
    async stop() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

async function safeGatewayRead(page, path, gateway) {
  const response = await page.request.get(path);
  const raw = await response.text();
  check(response.ok(), "setup-config-read");
  check(!raw.includes(gateway.state.token), "setup-browser-credential-leak");
  return JSON.parse(raw);
}

async function assertCleanGateway(page, configPath, gateway) {
  const config = await safeGatewayRead(page, "/api/config", gateway);
  const catalog = await safeGatewayRead(page, "/api/models", gateway);
  check(
    !existsSync(configPath) && config.configPresent === false && config.config === null,
    "setup-config-write",
  );
  check(catalog.models.length === 0, "setup-initial-models");
}

function setupDialog(page) {
  return page.getByRole("dialog", { name: "Connect Keiko to your internal LLMs", exact: true });
}

async function submitSetup(
  page,
  gateway,
  baseUrl,
  { deployments, observeTimeoutMs, warningModels } = {},
) {
  const dialog = setupDialog(page);
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Base URL", { exact: true }).fill(baseUrl);
  try {
    await dialog.getByLabel("API token", { exact: true }).fill(gateway.state.token);
  } catch {
    check(false, "setup-token-entry");
  }
  if (deployments !== undefined) {
    await dialog
      .getByLabel("Deployment names for Microsoft Foundry", { exact: true })
      .fill(deployments.join("\n"));
  }
  const warningKey =
    warningModels === undefined ? undefined : await watchSetupWarning(dialog, warningModels);
  const target = new URL(SETUP_ROUTE, page.url()).href;
  const [response] = await Promise.all([
    page.waitForResponse((row) => row.request().method() === "POST" && row.url() === target, {
      timeout: observeTimeoutMs,
    }),
    dialog.getByRole("button", { name: "Test & save", exact: true }).click(),
  ]);
  const sent = response.request().postDataJSON();
  check(
    sent.baseUrl === baseUrl &&
      (deployments === undefined || sameIds(sent.deploymentNames, deployments)),
    "setup-request-identity",
  );
  const raw = await response.text();
  check(!raw.includes(gateway.state.token), "setup-response-credential-leak");
  const id = await response.headerValue("X-Keiko-Correlation-Id");
  check(id, "setup-correlation-missing");
  gateway.state.setupIds.push(id);
  return {
    status: response.status(),
    body: JSON.parse(raw),
    id,
    warningKey,
  };
}

function sameIds(actual, expected) {
  return (
    Array.isArray(actual) && actual.slice().sort().join("\n") === expected.slice().sort().join("\n")
  );
}

export function verifiedSetup(result, tested, unverified) {
  check(result.status === 200 && result.body.ok === true && result.id, "setup-save-refused");
  check(sameIds(result.body.testedModelIds, tested), "setup-wrong-tested-models");
  const { unverifiedChatModelIds = [] } = result.body;
  check(sameIds(unverifiedChatModelIds, unverified), "setup-wrong-unverified-models");
}

function setupWarningObserver(panel, expected) {
  if (panel.querySelector("output.gw-success") !== null) return false;
  const heading = "Kept, but not verified as chat models: ";
  const verdict =
    ". Choose one in Chat or the Coding Workbench to check it, or verify it in Settings > Models.";
  let frame = 0;
  const schedulePaint = () => {
    if (frame === 0)
      frame = globalThis.requestAnimationFrame(() => {
        frame = 0;
        checkPaintedNotice();
      });
  };
  const observer = new globalThis.MutationObserver(schedulePaint);
  function checkPaintedNotice() {
    if (!panel.isConnected) return observer.disconnect();
    const notice = panel.querySelector("output.gw-success");
    if (!notice) return;
    const text = notice.textContent ?? "";
    const start = text.indexOf(heading);
    const end = start < 0 ? -1 : text.indexOf(verdict, start + heading.length);
    if (end < 0) return;
    const actual = text
      .slice(start + heading.length, end)
      .split(", ")
      .sort();
    if (actual.join("\n") !== expected.modelIds.join("\n")) return;
    if (!notice.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
      schedulePaint();
      return;
    }
    globalThis.sessionStorage.setItem(expected.key, "visible");
    observer.disconnect();
  }
  observer.observe(globalThis.document.documentElement, {
    subtree: true,
    childList: true,
    characterData: true,
  });
  return true;
}

async function watchSetupWarning(dialog, modelIds) {
  const key = "release-lab-setup-warning-" + randomBytes(12).toString("hex");
  const armed = await dialog.evaluate(setupWarningObserver, {
    key,
    modelIds: modelIds.slice().sort(),
  });
  check(armed, "setup-unverified-warning-initial-state");
  return key;
}

// The first connection keeps its result on screen until the person continues.
export async function continueSetup(page) {
  // The dialog can disappear in the old document before the new catalogue is ready.
  const next = setupDialog(page).getByRole("button", { name: "Continue", exact: true });
  await Promise.all([page.waitForEvent("load"), next.click()]);
}

async function visibleSetupWarning(page, { warningKey }) {
  check(warningKey, "setup-unverified-warning-observer");
  try {
    const observed = await page.waitForFunction(
      (key) => globalThis.sessionStorage.getItem(key) === "visible",
      warningKey,
      { timeout: 5000 },
    );
    await observed.dispose();
  } catch (cause) {
    check(false, "setup-unverified-warning-missing", { cause });
  }
  await continueSetup(page);
  await expect(setupDialog(page)).toBeHidden();
  await expect(page.locator("main.workspace")).toBeVisible();
  const cleared = await page.waitForFunction(
    (key) => {
      globalThis.sessionStorage.removeItem(key);
      return true;
    },
    warningKey,
    { timeout: 5000 },
  );
  await cleared.dispose();
}

function assertSealedSetup(configPath, gateway, modelIds) {
  const saved = readFileSync(configPath, "utf8");
  check(!saved.includes(gateway.state.token), "setup-plaintext-credential");
  const { providers } = JSON.parse(saved);
  check(
    sameIds(
      providers.map(({ modelId }) => modelId),
      modelIds,
    ),
    "setup-persisted-models",
  );
  check(
    providers.every(
      (provider) => provider.apiKey === undefined && provider.apiKeySecretRef?.startsWith("cred:"),
    ),
    "setup-credential-reference",
  );
}

function assertLoopbackSetupTraffic(gateway) {
  const { calls, credentialRejections, unexpectedRequests, faults } = gateway.state;
  check(
    credentialRejections === 0 && unexpectedRequests === 0 && faults === 0,
    "setup-fixture-dispatch",
  );
  check(
    calls.some(({ kind, path }) => kind === "metadata" && path.endsWith("/models")),
    "setup-no-metadata",
  );
}

function assertSetupActivity(stateDir, gateway) {
  const rows = logRows(stateDir);
  const log = JSON.stringify(rows);
  for (const text of [
    gateway.state.token,
    gateway.origin,
    "Fixture model rejected",
    "Fixture gateway busy",
  ])
    check(!log.includes(text), "setup-content-in-activity-log");
  for (const id of gateway.state.setupIds) {
    const related = rows.filter((row) => row.correlationId === id);
    check(
      related.some(
        (row) => row.op === "gateway.setup.target.accepted" && row.targetClass === "loopback",
      ) &&
        related.some(
          (row) =>
            row.op === "gateway.setup.metadata.resolved" &&
            row.discoverySource === "model-list" &&
            row.outcome === "available" &&
            row.completeness === "complete" &&
            row.loss === "none",
        ),
      "setup-activity-correlation",
    );
  }
}

function callsAfter(gateway, offset, kind) {
  return gateway.state.calls.slice(offset).filter((call) => call.kind === kind);
}

function assertDeclaredSetupWindows(models, listed) {
  for (const model of models.filter(({ kind }) => kind === "chat")) {
    const declared = listed.find(({ id }) => id === model.id)?.context_window;
    if (declared === undefined) continue;
    check(
      model.contextWindow === declared &&
        model.contextWindowAssumed !== true &&
        model.contextWindowReported !== true,
      "setup-declared-context-window",
    );
  }
}

async function assertSetupCatalog(page, gateway, ready, deferred) {
  const data = await safeGatewayRead(page, "/api/models?settleStartup=1", gateway);
  check(
    sameIds(
      data.models.filter(({ kind }) => kind === "chat").map(({ id }) => id),
      [...ready, ...deferred],
    ),
    "setup-catalog-chat-models",
  );
  for (const id of ready)
    check(
      data.models.some((model) => model.id === id && model.conversationReady === true),
      "setup-ready-model-missing",
    );
  for (const id of deferred)
    check(
      data.models.some(
        (model) =>
          model.id === id &&
          model.conversationReady === undefined &&
          model.toolCallingVerification?.status === "unverified",
      ),
      "setup-promoted-unverified",
    );
  assertDeclaredSetupWindows(data.models, gateway.state.listed);
  return data;
}

async function registerGatewayProject(page, root, caseId) {
  const home = join(root, `${caseId}-git-home`);
  mkdirSync(home, { mode: 0o700 });
  return registerCodingRepository(page, root, `${caseId}-project`, home);
}

async function stopSetupFixture(desktop, gateway) {
  const stopped = await Promise.allSettled([
    Promise.resolve().then(() => desktop?.stop()),
    Promise.resolve().then(() => gateway.stop()),
  ]);
  const failures = stopped.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  check(failures.length === 0, "setup-fixture-stop", {
    cause: new AggregateError(failures, "Gateway setup fixture cleanup failed"),
  });
}

async function cleanSetup(options, listed, caseId) {
  const stateDir = join(options.root, caseId);
  const configPath = join(stateDir, "keiko.config.json");
  const gateway = await startScriptedSetupGateway(listed);
  let desktop;
  const prepare = async () => {
    check(!existsSync(stateDir), "setup-profile-already-exists");
    desktop = await startInstalledDesktop({ ...options, stateDir, configPath, env: undefined });
    const projectPath = await registerGatewayProject(desktop.page, options.root, caseId);
    await desktop.page.goto("/");
    await assertTheme(desktop.page, options.theme ?? "light");
    await assertCleanGateway(desktop.page, configPath, gateway);
    check(gateway.state.calls.length === 0, "setup-probed-before-submit");
    return { desktop: { ...desktop, projectPath }, gateway, configPath, stateDir };
  };
  try {
    return await prepare();
  } catch (error) {
    return withCaseCleanup(Promise.reject(error), () => stopSetupFixture(desktop, gateway));
  }
}

async function setupFirstChat(desktop, expectedModel, title) {
  const { page, projectPath } = desktop;
  const created = await submitNewChat(page, title);
  const { chat, messages: initial } = await created.json();
  check(
    created.status() === 201 &&
      chat.id &&
      chat.projectPath === projectPath &&
      chat.selectedModel === expectedModel &&
      initial.length === 0,
    "setup-first-chat-default",
  );
  const region = page.getByRole("region", { name: `Chat — ${title}` });
  const composer = region.getByRole("textbox", { name: "Chat message" });
  await expect(composer).toBeVisible();
  const messages = async () => {
    const search = new URLSearchParams({ chatId: chat.id, projectPath: chat.projectPath });
    const response = await page.request.get(`/api/chats/messages?${search.toString()}`);
    check(response.ok(), "setup-chat-history");
    return (await response.json()).messages;
  };
  return { page, chat, region, composer, messages };
}

function setupChatPicker(chat) {
  return chat.region.locator('.cmp-model [aria-haspopup="listbox"]');
}

async function selectSetupModel(chat, gateway, offered, excluded, select = false) {
  const before = gateway.state.calls.length;
  await activateWindow(chat.region);
  const picker = setupChatPicker(chat);
  if (!select) await expect(picker).toContainText(offered);
  await picker.click();
  const menu = chat.page.getByRole("listbox");
  const option = menu.getByText(offered, { exact: true });
  await expect(option).toBeVisible();
  for (const model of excluded) await expect(menu.getByText(model, { exact: true })).toHaveCount(0);
  if (select) {
    await option.click();
    await expect(picker).toContainText(offered);
  } else {
    await chat.page.keyboard.press("Escape");
  }
  await safeGatewayRead(chat.page, "/api/models?settleStartup=1", gateway);
  check(callsAfter(gateway, before, "probe").length === 0, "setup-picker-probed-model");
}

function admittedSetupSend(status) {
  check(status === 200, "setup-inactive-first-send");
}

export async function refuseUnverifiedSetupSend(chat, gateway, modelId) {
  const before = gateway.state.calls.length;
  const { id, projectPath } = chat.chat;
  const response = await chat.page.request.post("/api/desktop/chat", {
    headers,
    data: { chatId: id, projectPath, modelId, content: `${TURN_PREFIX}blocked` },
  });
  await assertRefusal(response);
  check(
    callsAfter(gateway, before, "turn").length === 0 &&
      callsAfter(gateway, before, "probe").length === 0,
    "setup-unverified-model-used",
  );
  check((await chat.messages()).length === 0, "setup-denied-turn-persisted");
}

async function sendSetupTurn(chat, gateway, modelId, ordinal) {
  const offset = gateway.state.calls.length;
  const input = `${TURN_PREFIX}${String(ordinal)}.`;
  await chat.composer.fill(input);
  const target = new URL("/api/desktop/chat/stream", chat.page.url()).href;
  const [reply] = await Promise.all([
    waitForChatTurn(chat.page, (request) => setupChatTurn(request, target, chat.chat.id, input)),
    chat.region.getByRole("button", { name: "Send message", exact: true }).click(),
  ]);
  admittedSetupSend(reply.status());
  await rejectAdmission(reply);
  const saved = await completedReply(chat, ordinal, fixtureAnswer(modelId));
  check(
    saved.filter(({ role, content }) => role === "user" && content === input).length === 1,
    "setup-user-turn-persistence",
  );
  const turns = callsAfter(gateway, offset, "turn");
  check(turns.length === 1, "setup-turn-count", {
    cause: new Error(`Turn requests ${turns.length}`),
  });
  check(turns[0].model === modelId, "setup-turn-model");
  const probes = callsAfter(gateway, offset, "probe");
  check(probes.length === 0, "setup-turn-extra-probe", {
    cause: new Error(`Probe requests ${probes.length}`),
  });
}

function setupChatTurn(request, target, chatId, prompt) {
  if (request.url() !== target) return false;
  const body = request.postDataJSON();
  return body?.chatId === chatId && body.content === prompt;
}

async function explicitSetupActivation(page, gateway, modelId, artifact) {
  const before = gateway.state.calls.length;
  await activate(page, modelId, artifact.productVersion);
  const probes = callsAfter(gateway, before, "probe");
  check(
    probes.length > 0 && probes.every(({ model }) => model === modelId),
    "setup-wrong-explicit-probe",
  );
  check(callsAfter(gateway, before, "turn").length === 0, "setup-activation-sent-a-turn");
  await clickWindowChromeButton(
    page.getByRole("region", { name: /^Settings/u }),
    "Close Settings window",
  );
}

export async function verifyFirstGatewayConnection(desktop, gateway, configPath) {
  const { page } = desktop;
  const result = await submitSetup(page, gateway, `${gateway.origin}/v1`, {
    warningModels: [SETUP_PEER],
  });
  verifiedSetup(result, [SETUP_DEFAULT], [SETUP_PEER]);
  await visibleSetupWarning(page, result);
  const probes = callsAfter(gateway, 0, "probe");
  check(
    probes.length > 0 && probes.every(({ model }) => model === SETUP_DEFAULT),
    "setup-probed-listed-peer",
  );
  const embeddings = callsAfter(gateway, 0, "embedding");
  check(
    embeddings.length > 0 && embeddings.every(({ model }) => model === SETUP_EMBEDDING),
    "setup-wrong-embedding-probe",
  );
  check(callsAfter(gateway, 0, "turn").length === 0, "setup-automatic-user-inference");
  assertSealedSetup(configPath, gateway, [SETUP_DEFAULT, SETUP_PEER, SETUP_EMBEDDING]);
  const catalog = await assertSetupCatalog(page, gateway, [SETUP_DEFAULT], [SETUP_PEER]);
  check(catalog.embeddingModelId === SETUP_EMBEDDING, "setup-embedding-choice");
  const chat = await setupFirstChat(desktop, SETUP_DEFAULT, FIRST_CHAT);
  await selectSetupModel(chat, gateway, SETUP_DEFAULT, [SETUP_PEER, SETUP_EMBEDDING]);
  await refuseUnverifiedSetupSend(chat, gateway, SETUP_PEER);
  await sendSetupTurn(chat, gateway, SETUP_DEFAULT, 1);
  return chat;
}

async function verifySetupRestart(desktop, gateway, chat) {
  const before = gateway.state.calls.length;
  await desktop.restart();
  await chat.page.reload();
  await expect(setupChatPicker(chat)).toContainText(SETUP_PEER);
  await assertSetupCatalog(chat.page, gateway, [SETUP_DEFAULT, SETUP_PEER], []);
  check(
    callsAfter(gateway, before, "probe").length === 0 &&
      callsAfter(gateway, before, "turn").length === 0,
    "setup-restart-reprobed-chat",
  );
  const restored = await chat.messages();
  check(
    sameIds(
      restored.filter(({ role }) => role === "assistant").map(({ content }) => content.trim()),
      [fixtureAnswer(SETUP_DEFAULT), fixtureAnswer(SETUP_PEER)],
    ),
    "setup-restart-history",
  );
  await sendSetupTurn(chat, gateway, SETUP_PEER, 3);
}

export async function firstGatewayActivation(options) {
  const { desktop, gateway, configPath, stateDir } = await cleanSetup(
    options,
    ORIGINAL_MODELS,
    "first-gateway",
  );
  await withCaseCleanup(checkFirstGatewayActivation(options, desktop, gateway, configPath), () =>
    stopSetupFixture(desktop, gateway),
  );
  assertSetupActivity(stateDir, gateway);
  return { status: "passed", negativeControl: "passed" };
}

async function checkFirstGatewayActivation(options, desktop, gateway, configPath) {
  const chat = await verifyFirstGatewayConnection(desktop, gateway, configPath);
  await explicitSetupActivation(chat.page, gateway, SETUP_PEER, options.artifact);
  await expect(setupChatPicker(chat)).toContainText(SETUP_DEFAULT);
  await selectSetupModel(chat, gateway, SETUP_PEER, [SETUP_EMBEDDING], true);
  await sendSetupTurn(chat, gateway, SETUP_PEER, 2);
  await verifySetupRestart(desktop, gateway, chat);
  assertLoopbackSetupTraffic(gateway);
}

export async function verifySetupNetworkRefusal(desktop, gateway, configPath) {
  const { page } = desktop;
  gateway.state.fault = "disconnected";
  const result = await submitSetup(page, gateway, gateway.origin);
  check(
    result.status === 502 && result.body.error?.code === "GATEWAY_SETUP_FAILED",
    "setup-no-connection-admitted",
  );
  await expect(setupDialog(page).getByRole("alert")).toContainText(
    "could not reach the provider endpoint",
  );
  await assertCleanGateway(page, configPath, gateway);
  await mustReject("setup-save-refused", () =>
    verifiedSetup(result, [SETUP_DEFAULT], [SETUP_PEER]),
  );
  const probes = callsAfter(gateway, 0, "probe");
  check(
    probes.every(({ model }) => model === SETUP_REJECTED),
    "setup-disconnect-advanced-walk",
  );
  check(
    sameIds(
      [...new Set(probes.map(({ path }) => path))],
      ["/chat/completions", "/v1/chat/completions"],
    ),
    "setup-no-base-url-fallback",
  );
}

export async function verifySetupNoVerdict(desktop, gateway, configPath, artifact) {
  const { page } = desktop;
  const before = gateway.state.calls.length;
  gateway.state.fault = "overloaded";
  const result = await submitSetup(page, gateway, gateway.origin, {
    warningModels: [SETUP_DEFAULT, SETUP_PEER],
  });
  verifiedSetup(result, [], [SETUP_DEFAULT, SETUP_PEER]);
  await mustReject("setup-wrong-tested-models", () =>
    verifiedSetup(result, [SETUP_DEFAULT], [SETUP_PEER]),
  );
  check(
    sameIds(result.body.droppedChatModelIds, [SETUP_REJECTED, WILDCARD]),
    "setup-rejected-or-wildcard-retained",
  );
  await visibleSetupWarning(page, result);
  const modelsProbed = [...new Set(callsAfter(gateway, before, "probe").map(({ model }) => model))];
  check(
    modelsProbed.join("\n") === [SETUP_REJECTED, SETUP_DEFAULT].join("\n"),
    "setup-no-verdict-probe-order",
  );
  assertSealedSetup(configPath, gateway, [SETUP_DEFAULT, SETUP_PEER]);
  await assertSetupCatalog(page, gateway, [], [SETUP_DEFAULT, SETUP_PEER]);
  const chat = await setupFirstChat(desktop, SETUP_DEFAULT, "Deferred gateway conversation");
  await expect(chat.region.getByTestId("chat-setup-hint")).toBeVisible();
  await refuseUnverifiedSetupSend(chat, gateway, SETUP_DEFAULT);
  const beforeWorkbench = gateway.state.calls.length;
  await passiveWorkbench({ ...desktop, modelId: SETUP_DEFAULT }, "conversation-not-ready");
  check(
    callsAfter(gateway, beforeWorkbench, "probe").length === 0 &&
      callsAfter(gateway, beforeWorkbench, "turn").length === 0,
    "setup-passive-workbench-probed",
  );
  gateway.state.fault = undefined;
  await explicitSetupActivation(page, gateway, SETUP_DEFAULT, artifact);
  await assertSetupCatalog(page, gateway, [SETUP_DEFAULT], [SETUP_PEER]);
  await selectSetupModel(
    chat,
    gateway,
    SETUP_DEFAULT,
    [SETUP_PEER, SETUP_REJECTED, WILDCARD],
    true,
  );
  await sendSetupTurn(chat, gateway, SETUP_DEFAULT, 1);
}

export async function verifyWildcardOnlySetup(options) {
  const { desktop, gateway, configPath, stateDir } = await cleanSetup(
    options,
    [{ id: WILDCARD, mode: "chat" }],
    "wildcard-only",
  );
  await withCaseCleanup(checkWildcardOnlySetup(desktop, gateway, configPath), () =>
    stopSetupFixture(desktop, gateway),
  );
  assertSetupActivity(stateDir, gateway);
}

async function checkWildcardOnlySetup(desktop, gateway, configPath) {
  const { page } = desktop;
  const result = await submitSetup(page, gateway, `${gateway.origin}/v1`);
  check(
    result.status === 502 && result.body.error?.code === "GATEWAY_SETUP_FAILED",
    "setup-wildcard-only-admitted",
  );
  await expect(setupDialog(page).getByRole("alert")).toContainText("only wildcard route patterns");
  await assertCleanGateway(page, configPath, gateway);
  check(
    gateway.state.calls.every(({ kind }) => kind === "metadata"),
    "setup-wildcard-only-inference",
  );
  await mustReject("setup-save-refused", () => verifiedSetup(result, [WILDCARD], []));
  assertLoopbackSetupTraffic(gateway);
}

export function assertNamedSetupProbes(calls) {
  const expected = NAMED_MODELS.flatMap((model) =>
    NAMED_PROBES.map((probe) => `${model}/${probe}`),
  );
  const probes = calls.filter(({ kind }) => kind === "probe");
  check(
    sameIds(
      probes.map(({ model, probe }) => `${model}/${probe}`),
      expected,
    ) && probes.every(({ path }) => path === "/v1/chat/completions"),
    "setup-named-probe-round",
  );
  const embeddings = calls.filter(({ kind }) => kind === "embedding");
  const setupEmbeddings = embeddings.filter(({ probe }) => probe === "setup-embedding");
  check(
    setupEmbeddings.length === 1 &&
      embeddings.every(
        ({ model, path }) => model === SETUP_EMBEDDING && path === "/v1/embeddings",
      ) &&
      !calls.some(({ kind }) => kind === "turn"),
    "setup-named-embedding-round",
  );
}

export async function rejectNamedSetupProbes(calls) {
  for (const phase of NAMED_PROBES) {
    await mustReject("setup-named-probe-round", () =>
      assertNamedSetupProbes(
        calls.filter(({ model, probe }) => model !== SETUP_PEER || probe !== phase),
      ),
    );
  }
  await mustReject("setup-named-probe-round", () =>
    assertNamedSetupProbes([
      ...calls,
      { kind: "probe", model: SETUP_LISTED_ONLY, probe: "basic", path: "/v1/chat/completions" },
    ]),
  );
  await mustReject("setup-named-embedding-round", () =>
    assertNamedSetupProbes(
      calls.map((call) => (call.kind === "embedding" ? { ...call, probe: "other" } : call)),
    ),
  );
  await mustReject("setup-named-probe-round", () =>
    assertNamedSetupProbes(
      calls.map((call) => (call.kind === "probe" ? { ...call, path: "/chat/completions" } : call)),
    ),
  );
}

async function assertNamedSetupConfig(configPath, gateway) {
  assertSealedSetup(configPath, gateway, NAMED_DEPLOYMENTS);
  const { providers } = JSON.parse(readFileSync(configPath, "utf8"));
  check(
    providers.every(({ baseUrl }) => baseUrl === `${gateway.origin}/v1`),
    "setup-named-persisted-endpoint",
  );
  const named = NAMED_MODELS.map((modelId) =>
    providers.find((provider) => provider.modelId === modelId),
  );
  const fingerprints = named.map(savedNamedFingerprint);
  const [first, peer] = named;
  await mustReject("setup-named-persisted-verification", () =>
    savedNamedFingerprint({
      ...first,
      capability: {
        ...first.capability,
        toolCallingVerification: peer.capability.toolCallingVerification,
      },
    }),
  );
  return fingerprints;
}

function savedNamedFingerprint(provider) {
  const { capability } = provider;
  check(
    capability?.kind === "chat" &&
      capability.supportsResponseFormat === true &&
      capability.structuredOutput === true &&
      capability.toolCalling === true,
    "setup-named-persisted-capabilities",
  );
  const proof = capability.toolCallingVerification;
  check(
    proof?.status === "verified" &&
      proof.probe === "gateway-tool-calling-v1" &&
      proof.configurationFingerprint === toolCallingConfigurationFingerprint(provider),
    "setup-named-persisted-verification",
  );
  return proof.configurationFingerprint;
}

function assertNamedSetupActivity(stateDir, id, fingerprints) {
  const rows = logRows(stateDir).filter(
    (row) => row.correlationId === id && row.op === "gateway.tool-calling.verification",
  );
  check(
    new Set(fingerprints).size === NAMED_MODELS.length &&
      sameIds(
        rows.map(({ configurationFingerprint }) => configurationFingerprint),
        fingerprints,
      ) &&
      rows.every(
        ({ verificationStatus, completeness, loss }) =>
          verificationStatus === "verified" && completeness === "complete" && loss === "none",
      ),
    "setup-named-verification-correlation",
  );
}

export async function verifyNamedSetup(options) {
  const listed = [{ id: SETUP_LISTED_ONLY, mode: "chat" }, ...ORIGINAL_MODELS];
  const { desktop, gateway, configPath, stateDir } = await cleanSetup(
    options,
    listed,
    "named-setup",
  );
  gateway.state.onInference = namedSetupInference;
  const published = await withCaseCleanup(checkNamedSetup(desktop, gateway, configPath), () =>
    stopSetupFixture(desktop, gateway),
  );
  assertSetupActivity(stateDir, gateway);
  assertNamedSetupActivity(stateDir, published.id, published.fingerprints);
}

async function checkNamedSetup(desktop, gateway, configPath) {
  const { page } = desktop;
  const result = await submitSetup(page, gateway, `${gateway.origin}/v1`, {
    deployments: NAMED_DEPLOYMENTS,
  });
  verifiedSetup(result, NAMED_MODELS, []);
  await continueSetup(page);
  await expect(setupDialog(page)).toBeHidden();
  await expect(page.locator("main.workspace")).toBeVisible();
  const catalog = await assertSetupCatalog(page, gateway, NAMED_MODELS, []);
  check(catalog.embeddingModelId === SETUP_EMBEDDING, "setup-named-embedding-choice");
  assertLoopbackSetupTraffic(gateway);
  const published = {
    id: result.id,
    fingerprints: await assertNamedSetupConfig(configPath, gateway),
  };
  assertNamedSetupProbes(gateway.state.calls);
  await rejectNamedSetupProbes(gateway.state.calls);
  return published;
}

function holdDiscoveryCompletion(gateway, configPath) {
  const observations = [];
  gateway.state.onInference = (reply, body, call) => {
    if (
      call.model !== SETUP_DEFAULT ||
      call.path !== "/v1/chat/completions" ||
      namedProbeKind(body) !== "basic"
    )
      return false;
    const arrived = performance.now();
    const observation = { configPresent: existsSync(configPath) };
    observations.push(observation);
    reply.once("close", () => {
      observation.durationMs = performance.now() - arrived;
      observation.closedWithoutReply = !reply.writableEnded && !reply.headersSent;
    });
    return true;
  };
  return observations;
}

function withinDiscoveryDeadline(durationMs, earlyAllowanceMs) {
  return (
    Number.isFinite(durationMs) &&
    durationMs >= discoveryCompletionDeadlineMs - earlyAllowanceMs &&
    durationMs <= discoveryCompletionDeadlineMs + completionObservationMarginMs
  );
}

function setupTimeoutTerminal(rows, id) {
  const related = rows.filter(({ correlationId }) => correlationId === id);
  const started = related.filter(({ op }) => op === "gateway.chat.started");
  const failed = related.filter(({ op }) => op === "gateway.chat.failed");
  check(
    started.length === 1 &&
      failed.length === 1 &&
      !related.some(({ op }) => op === "gateway.chat.completed"),
    "setup-timeout-correlation",
  );
  check(
    started[0].modelId === SETUP_DEFAULT &&
      failed[0].modelId === SETUP_DEFAULT &&
      Boolean(started[0].requestId) &&
      started[0].requestId === failed[0].requestId,
    "setup-timeout-correlation",
  );
  assertSetupTimeoutDiagnostic(related, failed[0]);
  return failed[0];
}

function assertSetupTimeoutDiagnostic(rows, terminal) {
  const expectedCode = setupDeadlineCodes.get(terminal.errorKind);
  const diagnostics = rows.filter(
    ({ op, source }) =>
      op === "server.diagnostic.failure" && source === "gateway.setup.chat-smoke-probe",
  );
  check(
    typeof expectedCode === "string" &&
      diagnostics.length === 1 &&
      diagnostics[0].gatewayRequestId === terminal.requestId &&
      diagnostics[0].code === expectedCode,
    "setup-timeout-classification",
  );
}

export function assertSetupCompletionTimeout(observation, rows, id) {
  check(
    observation?.closedWithoutReply === true &&
      observation.configPresent === false &&
      withinDiscoveryDeadline(observation.durationMs, 250),
    "setup-timeout-provider-window",
  );
  const terminal = setupTimeoutTerminal(rows, id);
  check(
    terminal.streaming === false &&
      terminal.outputExhausted === false &&
      withinDiscoveryDeadline(terminal.durationMs, 10),
    "setup-timeout-terminal-window",
  );
}

export async function rejectSetupCompletionTimeout(observation, rows, id) {
  for (const durationMs of [
    discoveryCompletionDeadlineMs - 1_000,
    discoveryCompletionDeadlineMs + 3_000,
  ]) {
    await mustReject("setup-timeout-provider-window", () =>
      assertSetupCompletionTimeout({ ...observation, durationMs }, rows, id),
    );
  }
  await mustReject("setup-timeout-provider-window", () =>
    assertSetupCompletionTimeout({ ...observation, closedWithoutReply: false }, rows, id),
  );
  await mustReject("setup-timeout-correlation", () =>
    assertSetupCompletionTimeout(
      observation,
      rows.filter(({ op, correlationId }) => op !== "gateway.chat.failed" || correlationId !== id),
      id,
    ),
  );
  await mustReject("setup-timeout-classification", () =>
    assertSetupCompletionTimeout(
      observation,
      rows.map((row) =>
        row.correlationId === id && row.source === "gateway.setup.chat-smoke-probe"
          ? { ...row, gatewayRequestId: "unrelated-completion-attempt" }
          : row,
      ),
      id,
    ),
  );
}

async function measureDiscoveryTimeout({ desktop, gateway, configPath }, observations) {
  const { page } = desktop;
  const retained = [SETUP_DEFAULT, SETUP_PEER];
  const result = await submitSetup(page, gateway, `${gateway.origin}/v1`, {
    observeTimeoutMs: discoveryCompletionDeadlineMs + 5_000,
    warningModels: retained,
  });
  verifiedSetup(result, [], retained);
  await visibleSetupWarning(page, result);
  assertSealedSetup(configPath, gateway, retained);
  await assertSetupCatalog(page, gateway, [], retained);
  assertLoopbackSetupTraffic(gateway);
  const probes = gateway.state.calls.filter(({ kind }) => kind !== "metadata");
  check(
    probes.length === 1 &&
      probes[0].kind === "probe" &&
      probes[0].model === SETUP_DEFAULT &&
      probes[0].path === "/v1/chat/completions" &&
      observations.length === 1,
    "setup-timeout-probe-count",
  );
  await expect.poll(() => observations[0].closedWithoutReply).toBe(true);
  return result.id;
}

export async function verifySetupCompletionTimeout(options) {
  const listed = ORIGINAL_MODELS.filter(({ mode }) => mode === "chat");
  const fixture = await cleanSetup(options, listed, "completion-timeout-setup");
  const { desktop, gateway, configPath, stateDir } = fixture;
  const observations = holdDiscoveryCompletion(gateway, configPath);
  const id = await withCaseCleanup(measureDiscoveryTimeout(fixture, observations), () =>
    stopSetupFixture(desktop, gateway),
  );
  const rows = logRows(stateDir);
  assertSetupActivity(stateDir, gateway);
  assertSetupCompletionTimeout(observations[0], rows, id);
  await rejectSetupCompletionTimeout(observations[0], rows, id);
}

function assertProxiedRequests({ connected, credentialForwards }, requests) {
  check(
    connected > 0 &&
      credentialForwards === 0 &&
      requests.length > 0 &&
      requests.every((proxied) => proxied === true),
    "setup-tls-proxy-bypassed",
  );
}

export async function verifyUntrustedSetup({ desktop, configPath }, gateway, proxy) {
  const { page } = desktop;
  const connected = proxy.state.connected;
  const requests = gateway.state.tlsRequests.length;
  const result = await submitSetup(page, gateway, `${gateway.origin}/v1`);
  const message =
    "Credentials could not be verified. candidate 1: This computer does not trust the gateway's certificate. Add your company's certificate to connect.";
  check(
    result.status === 502 && result.body.error?.code === "GATEWAY_CERTIFICATE_UNTRUSTED",
    "setup-tls-untrusted-admitted",
  );
  check(result.body.error.message === message, "setup-tls-untrusted-result");
  const alert = setupDialog(page).getByRole("alert");
  await expect(alert).toContainText("Keiko can't trust this gateway's certificate");
  await assertCleanGateway(page, configPath, gateway);
  const credentials = join(dirname(configPath), "credentials");
  check(
    !existsSync(join(credentials, "provider-credentials.vault")) &&
      !existsSync(join(credentials, "provider-credentials-vault.key")),
    "setup-tls-untrusted-credential-persisted",
  );
  check(
    proxy.state.connected > connected &&
      proxy.state.credentialForwards === 0 &&
      gateway.state.tlsRequests.length === requests,
    "setup-tls-untrusted-origin-reached",
  );
  await mustReject("setup-save-refused", () => verifiedSetup(result, [SETUP_DEFAULT], []));
}

export async function verifyTrustedSetup({ desktop, configPath }, gateway, proxy) {
  const { page } = desktop;
  const result = await submitSetup(page, gateway, `${gateway.origin}/v1`);
  verifiedSetup(result, [SETUP_DEFAULT], []);
  await continueSetup(page);
  await expect(setupDialog(page)).toBeHidden();
  await assertSetupCatalog(page, gateway, [SETUP_DEFAULT], []);
  assertSealedSetup(configPath, gateway, [SETUP_DEFAULT]);
  check(
    !Object.hasOwn(JSON.parse(readFileSync(configPath, "utf8")), "egress"),
    "setup-tls-environment-persisted",
  );
  const chat = await setupFirstChat(desktop, SETUP_DEFAULT, "Proxied gateway conversation");
  await sendSetupTurn(chat, gateway, SETUP_DEFAULT, 1);
  const { tlsRequests } = gateway.state;
  assertLoopbackSetupTraffic(gateway);
  assertProxiedRequests(proxy.state, tlsRequests);
  await mustReject("setup-tls-proxy-bypassed", () =>
    assertProxiedRequests(proxy.state, [...tlsRequests, false]),
  );
}

async function runProxySetup(options, gateway, proxy, label, caPath) {
  const stateDir = join(options.root, label);
  const configPath = join(stateDir, "keiko.config.json");
  const desktop = await startInstalledDesktop({
    ...options,
    stateDir,
    configPath,
    gatewayProxyPort: proxy.port,
    env: caPath === undefined ? undefined : { KEIKO_CA_BUNDLE_PATH: caPath },
  });
  const context = { desktop, options, configPath, stateDir, label };
  await withCaseCleanup(
    inspectProxySetup(context, gateway, proxy, caPath !== undefined),
    desktop.stop,
  );
}

async function inspectProxySetup(
  { desktop, options, configPath, stateDir, label },
  gateway,
  proxy,
  trusted,
) {
  const projectPath = await registerGatewayProject(desktop.page, options.root, label);
  await desktop.page.goto("/");
  await assertTheme(desktop.page, options.theme ?? "light");
  await assertCleanGateway(desktop.page, configPath, gateway);
  const scenario = { desktop: { ...desktop, projectPath }, configPath };
  if (trusted) await verifyTrustedSetup(scenario, gateway, proxy);
  else await verifyUntrustedSetup(scenario, gateway, proxy);
  const latest = gateway.state.setupIds.at(-1);
  await expect(() => assertSetupTlsAudit(logRows(stateDir), latest, trusted)).toPass({
    timeout: 5000,
  });
  const rows = logRows(stateDir);
  if (!trusted)
    await mustReject("setup-tls-certificate-evidence", () =>
      assertSetupTlsAudit(
        rows.filter((row) => row.correlationId !== latest || !isSetupTlsFailure(row)),
        latest,
        false,
      ),
    );
  const records = JSON.stringify(rows);
  check(
    !records.includes(gateway.state.token) && !records.includes(gateway.origin),
    "setup-tls-diagnostic-content",
  );
}

function isSetupTlsFailure(row) {
  return (
    row.op === "server.diagnostic.failure" &&
    row.source === "gateway.setup.provider-verify" &&
    row.code === "TLS_CA_FAILURE"
  );
}

function assertSetupTlsAudit(rows, correlation, trusted) {
  const relevant = rows.filter(({ correlationId }) => correlationId === correlation);
  check(
    relevant.some(
      (row) => row.op === "gateway.setup.target.accepted" && row.targetClass === "loopback",
    ),
    "setup-tls-target-evidence",
  );
  check(
    relevant.some(
      (row) =>
        row.op === "gateway.setup.metadata.resolved" &&
        row.outcome === (trusted ? "available" : "unavailable"),
    ),
    "setup-tls-metadata-evidence",
  );
  const callOutcome = trusted ? "http.gateway.fetch.completed" : "http.gateway.fetch.failed";
  check(
    relevant.some((row) => row.op === callOutcome && row.endpointClass === "loopback"),
    "setup-tls-transport-evidence",
  );
  if (!trusted) check(relevant.some(isSetupTlsFailure), "setup-tls-certificate-evidence");
}

async function exerciseProxyTrust(options, gateway, proxy, caPath) {
  await runProxySetup(options, gateway, proxy, "proxied-gateway-untrusted");
  await runProxySetup(options, gateway, proxy, "proxied-gateway-trusted", caPath);
  await runProxySetup(options, gateway, proxy, "proxied-gateway-untrusted-again");
}

async function runGatewayProxy(options, gateway, caPath) {
  const proxy = await loopbackConnectFixture(gateway.origin, gateway.state.token);
  gateway.state.proxyPeers = proxy.localPorts;
  await withCaseCleanup(exerciseProxyTrust(options, gateway, proxy, caPath), proxy.stop);
}

export async function verifyGatewayTlsProxy(options) {
  const identity = loopbackTlsIdentity();
  holdDiagnosticSecret(identity.key);
  const caPath = join(options.root, "setup-fixture-public-ca.pem");
  writeFileSync(caPath, identity.cert + "\n", { mode: 0o600, flag: "wx" });
  check(!readFileSync(caPath, "utf8").includes("PRIVATE KEY"), "setup-tls-fixture-key-on-disk");
  const gateway = await startScriptedSetupGateway([DEFAULT_CHAT], undefined, identity);
  holdDiagnosticSecret(gateway.state.token);
  await withCaseCleanup(runGatewayProxy(options, gateway, caPath), gateway.stop);
}

export async function gatewaySetupDiscoveryOutcomes(options) {
  const { desktop, gateway, configPath, stateDir } = await cleanSetup(
    options,
    MIXED_MODELS,
    "gateway-discovery-outcomes",
  );
  await withCaseCleanup(checkGatewayDiscoveryOutcomes(options, desktop, gateway, configPath), () =>
    stopSetupFixture(desktop, gateway),
  );
  assertSetupActivity(stateDir, gateway);
  await verifyWildcardOnlySetup(options);
  await verifyNamedSetup(options);
  await verifyGatewayTlsProxy(options);
  await verifySetupCompletionTimeout(options);
  return { status: "passed", negativeControl: "passed" };
}

async function checkGatewayDiscoveryOutcomes(options, desktop, gateway, configPath) {
  await verifySetupNetworkRefusal(desktop, gateway, configPath);
  await verifySetupNoVerdict(desktop, gateway, configPath, options.artifact);
  assertLoopbackSetupTraffic(gateway);
}

const MODEL_STATE_SELECTED = "lab-workbench-model-selected";
const MODEL_STATE_PEER = "lab-workbench-model-peer";
const MODEL_STATE_MODELS = [MODEL_STATE_SELECTED, MODEL_STATE_PEER];
const NOT_READY = "conversation-not-ready";
const VERIFYING = "model-verification-pending";
const TOOL_UNVERIFIED = "tool-calling-unverified";

function modelToolUnavailable(reply) {
  sendJson(reply, 503, { error: { code: "overloaded", message: "Fixture gateway busy" } });
}

function modelToolHold() {
  let armed = false;
  let held;
  const isOpen = () => held !== undefined && !held.destroyed && !held.writableEnded;
  return {
    arm: () => {
      armed = true;
    },
    isOpen,
    intercept(reply, body) {
      if (!body.tools?.some(({ function: tool }) => tool?.name === "report_readiness"))
        return false;
      if (armed) {
        check(body.model === MODEL_STATE_SELECTED && held === undefined, "model-state-tool-target");
        held = reply;
      } else {
        modelToolUnavailable(reply);
      }
      return true;
    },
    release() {
      armed = false;
      if (isOpen()) modelToolUnavailable(held);
    },
  };
}

function writeModelStateConfig(path, gateway) {
  const providers = MODEL_STATE_MODELS.map((modelId) => ({
    modelId,
    baseUrl: `${gateway.origin}/v1`,
  }));
  // Both deployments start with identically aged-out tool evidence and no conversation activation.
  // The installed parser must withhold tool admission, even though the fixture has a proof record.
  const capabilities = providers.map((provider) => ({
    ...createDefaultChatCapability(provider.modelId),
    contextWindow: 65_536,
    maxOutputTokens: 2_048,
    toolCalling: true,
    toolCallingVerification: {
      status: "verified",
      checkedAt: "2020-01-01T00:00:00.000Z",
      probe: "gateway-tool-calling-v1",
      configurationFingerprint: toolCallingConfigurationFingerprint(provider),
    },
  }));
  writeFileSync(path, JSON.stringify({ providers, capabilities }), { flag: "wx", mode: 0o600 });
  return Object.fromEntries(
    MODEL_STATE_MODELS.map((modelId) => [
      `KEIKO_MODEL_${modelId.replaceAll("-", "_").toUpperCase()}_API_KEY`,
      gateway.state.token,
    ]),
  );
}

async function modelStateSample(response, modelId, mode, gateway) {
  const raw = await response.text();
  const correlation = response.headers()["x-keiko-correlation-id"];
  check(
    response.status() === 200 &&
      matchesWorkbenchModelProfile(response, modelId, mode) &&
      correlation,
    "model-state-profile-route",
  );
  check(!raw.includes(gateway.state.token), "model-state-profile-credential");
  const profile = JSON.parse(raw);
  return { modelId, reason: profile.reason, status: profile.status, correlation };
}

async function readModelState(page, modelId, gateway) {
  const response = await page.request.get(workbenchModelProfilePath, {
    params: { modelId, check: "use" },
  });
  return modelStateSample(response, modelId, "use", gateway);
}

async function assertModelStateCatalog(page, gateway, active) {
  const { models } = await safeGatewayRead(page, "/api/models?settleStartup=1", gateway);
  check(
    sameIds(
      models.map(({ id }) => id),
      MODEL_STATE_MODELS,
    ),
    "model-state-fixture-models",
  );
  check(
    models.every(
      ({ id, conversationReady, toolCalling }) =>
        toolCalling === false && conversationReady === (id === active ? true : undefined),
    ),
    "model-state-fixture-readiness",
  );
}

async function openModelStateWorkbench(page, repository, gateway) {
  const frames = page.locator('section[aria-label="Coding Workbench"][data-state]');
  const count = await frames.count();
  const [response] = await Promise.all([
    waitForWorkbenchModelProfile(page, MODEL_STATE_SELECTED, "use"),
    page.getByRole("button", { name: "Coding Workbench", exact: true }).click(),
  ]);
  await expect(frames).toHaveCount(count + 1);
  const frame = frames.last();
  await chooseCodingRepository(frame, repository);
  await expect(
    frame.getByRole("combobox", { name: `Coding model: ${MODEL_STATE_SELECTED}`, exact: true }),
  ).toBeVisible();
  const button = frame.getByRole("button", { name: "Check tool calling", exact: true });
  await expect(button).toBeEnabled();
  return {
    frame,
    button,
    opened: await modelStateSample(response, MODEL_STATE_SELECTED, "use", gateway),
  };
}

async function sampleHeldModelStates(page, gateway, hold) {
  await expect.poll(hold.isOpen).toBe(true);
  const arrived = gateway.state.calls.length;
  // Start the selected read first. It may join the held proof; the peer must return ahead of it.
  const selectedRead = readModelState(page, MODEL_STATE_SELECTED, gateway);
  const peerRead = readModelState(page, MODEL_STATE_PEER, gateway);
  const first = await Promise.race([selectedRead, peerRead]);
  const [selected, peer] = await Promise.all([selectedRead, peerRead]);
  return {
    first: first.modelId,
    selected,
    peer,
    arrived,
    sampled: gateway.state.calls.length,
    providerHeld: hold.isOpen(),
  };
}

async function modelStateCheck(workbench, gateway, hold) {
  const { frame, button } = workbench;
  const page = frame.page();
  await expectWorkbenchReadiness(frame);
  hold.arm();
  const [explicitReply, held] = await Promise.all([
    waitForWorkbenchModelProfile(page, MODEL_STATE_SELECTED, "1"),
    sampleHeldModelStates(page, gateway, hold),
    button.click(),
  ]);
  const explicit = await modelStateSample(explicitReply, MODEL_STATE_SELECTED, "1", gateway);
  await expectWorkbenchReadiness(frame, "Keiko is still checking this model with the gateway.");
  await expect(button).toBeHidden();
  const nextRead = waitForWorkbenchModelProfile(page, MODEL_STATE_SELECTED, null);
  hold.release();
  const refresh = await modelStateSample(await nextRead, MODEL_STATE_SELECTED, null, gateway);
  await expect(button).toBeEnabled();
  await expectWorkbenchReadiness(
    frame,
    "The gateway has not confirmed yet that this model can call tools.",
  );
  const [settled, peerAfter] = await Promise.all([
    readModelState(page, MODEL_STATE_SELECTED, gateway),
    readModelState(page, MODEL_STATE_PEER, gateway),
  ]);
  return { explicit, held, refresh, settled, peerAfter };
}

async function sampleWorkbenchModelState(desktop, gateway, hold, options) {
  const { page } = desktop;
  const repository = await registerGatewayProject(page, options.root, "workbench-model-state");
  await page.goto("/");
  await assertTheme(page, options.theme ?? "light");
  await assertModelStateCatalog(page, gateway, undefined);
  const beforeCold = gateway.state.calls.length;
  const cold = await readModelState(page, MODEL_STATE_PEER, gateway);
  check(gateway.state.calls.length === beforeCold, "model-state-cold-traffic");
  await explicitSetupActivation(page, gateway, MODEL_STATE_SELECTED, options.artifact);
  await assertModelStateCatalog(page, gateway, MODEL_STATE_SELECTED);
  const beforeOpen = gateway.state.calls.length;
  const workbench = await openModelStateWorkbench(page, repository, gateway);
  check(gateway.state.calls.length === beforeOpen, "model-state-open-traffic");
  const lifecycle = await modelStateCheck(workbench, gateway, hold);
  return { cold, opened: workbench.opened, lifecycle, beforeOpen };
}

function assertModelStateReason(sample, expected, phase) {
  const status = ["available", "unavailable"].includes(sample.status)
    ? sample.status
    : "unrecognized";
  const reason = [NOT_READY, VERIFYING, TOOL_UNVERIFIED].includes(sample.reason)
    ? sample.reason
    : "unrecognized";
  check(
    sample.status === "unavailable" && sample.reason === expected,
    sample.modelId === MODEL_STATE_PEER
      ? "model-state-peer-readiness"
      : "model-state-selected-readiness",
    {
      cause: new Error(
        `${phase} expected unavailable/${expected} and observed ${status}/${reason}`,
      ),
    },
  );
}

export function assertModelStatePhases(samples) {
  const {
    cold,
    opened,
    lifecycle: { explicit, held, refresh, settled, peerAfter },
  } = samples;
  assertModelStateReason(cold, NOT_READY, "Inactive peer before activation");
  assertModelStateReason(opened, TOOL_UNVERIFIED, "Activated model when opening the Workbench");
  assertModelStateReason(explicit, VERIFYING, "Explicit check of the selected model");
  assertModelStateReason(held.selected, VERIFYING, "Selected model during its tool check");
  check(held.providerHeld, "model-state-provider-not-held");
  check(held.first === MODEL_STATE_PEER, "model-state-peer-joined");
  assertModelStateReason(held.peer, NOT_READY, "Inactive peer during the selected model's check");
  assertModelStateReason(refresh, TOOL_UNVERIFIED, "Selected model after an inconclusive check");
  assertModelStateReason(
    settled,
    TOOL_UNVERIFIED,
    "Selected model on a passive read after settlement",
  );
  assertModelStateReason(peerAfter, NOT_READY, "Inactive peer after the selected model's check");
}

function assertModelStateTraffic(samples, calls) {
  const {
    beforeOpen,
    lifecycle: { held },
  } = samples;
  const sent = calls.slice(beforeOpen);
  check(
    held.arrived === beforeOpen + 2 &&
      held.sampled === held.arrived &&
      calls.length === held.sampled &&
      sent.every(({ kind, model }) => kind === "probe" && model === MODEL_STATE_SELECTED),
    "model-state-passive-traffic",
  );
}

function assertModelStateProjection({ correlation, reason }, rows) {
  const observed = rows.filter(
    (row) =>
      row.correlationId === correlation &&
      row.op === "coding-sidecar.gateway.readiness-insufficient",
  );
  check(
    observed.length === 1 &&
      observed[0].reason === reason &&
      observed[0].probeMode === (reason === VERIFYING ? "pending" : "passive") &&
      observed[0].completeness === "complete" &&
      observed[0].loss === "none",
    "model-state-profile-log",
  );
}

function assertModelStateActivity(samples, rows) {
  const {
    cold,
    opened,
    lifecycle: { explicit, held, refresh, settled, peerAfter },
  } = samples;
  const profiles = [cold, opened, explicit, held.selected, held.peer, refresh, settled, peerAfter];
  check(
    new Set(profiles.map(({ correlation }) => correlation)).size === profiles.length,
    "model-state-correlation-reused",
  );
  for (const sample of profiles) assertModelStateProjection(sample, rows);
  const scopes = rows.filter(
    (row) => row.op === "gateway.readiness.scope" && row.modelKind === "tool-calling",
  );
  check(
    scopes.length === 1 &&
      scopes[0].correlationId === explicit.correlation &&
      scopes[0].reason === "selection" &&
      scopes[0].listedModelCount === 2 &&
      scopes[0].checkedModelCount === 1 &&
      scopes[0].completeness === "complete" &&
      scopes[0].loss === "none",
    "model-state-probe-scope",
  );
}

export async function rejectModelStateControls(samples, calls, rows) {
  const { lifecycle } = samples;
  const withHeld = (patch) => ({
    ...samples,
    lifecycle: { ...lifecycle, held: { ...lifecycle.held, ...patch } },
  });
  await mustReject("model-state-peer-readiness", () =>
    assertModelStatePhases(
      withHeld({
        peer: { ...lifecycle.held.peer, reason: VERIFYING },
      }),
    ),
  );
  await mustReject("model-state-peer-joined", () =>
    assertModelStatePhases(withHeld({ first: MODEL_STATE_SELECTED })),
  );
  await mustReject("model-state-selected-readiness", () =>
    assertModelStatePhases(
      withHeld({
        selected: { ...lifecycle.held.selected, reason: TOOL_UNVERIFIED },
      }),
    ),
  );
  await mustReject("model-state-selected-readiness", () =>
    assertModelStatePhases({
      ...samples,
      lifecycle: { ...lifecycle, settled: { ...lifecycle.settled, reason: VERIFYING } },
    }),
  );
  await mustReject("model-state-passive-traffic", () =>
    assertModelStateTraffic(samples, [...calls, { kind: "probe", model: MODEL_STATE_PEER }]),
  );
  await mustReject("model-state-probe-scope", () =>
    assertModelStateActivity(
      samples,
      rows.filter((row) => row.op !== "gateway.readiness.scope"),
    ),
  );
}

export async function workbenchModelState(options) {
  const hold = modelToolHold();
  const gateway = await startScriptedSetupGateway(
    MODEL_STATE_MODELS.map((id) => ({ id, mode: "chat" })),
    hold.intercept,
  );
  const stateDir = join(options.root, "model-state");
  const configPath = join(options.root, "model-state.json");
  holdDiagnosticSecret(gateway.state.token);
  holdDiagnosticSecret(gateway.origin);
  const trial = { gateway, hold, stateDir, configPath, desktop: undefined };
  const samples = await withCaseCleanup(collectWorkbenchModelState(options, trial), () => {
    hold.release();
    return stopSetupFixture(trial.desktop, gateway);
  });
  const { calls, credentialRejections, unexpectedRequests, faults } = gateway.state;
  check(
    credentialRejections === 0 && unexpectedRequests === 0 && faults === 0,
    "model-state-provider-fault",
  );
  check(
    !readFileSync(configPath, "utf8").includes(gateway.state.token),
    "model-state-config-credential",
  );
  const rows = logRows(stateDir);
  check(!JSON.stringify(rows).includes(gateway.state.token), "model-state-log-credential");
  assertModelStateTraffic(samples, calls);
  assertModelStatePhases(samples);
  assertModelStateActivity(samples, rows);
  await rejectModelStateControls(samples, calls, rows);
  return { status: "passed", negativeControl: "passed" };
}

async function collectWorkbenchModelState(options, trial) {
  const { gateway, hold, stateDir, configPath } = trial;
  const env = writeModelStateConfig(configPath, gateway);
  trial.desktop = await startInstalledDesktop({ ...options, stateDir, configPath, env });
  return sampleWorkbenchModelState(trial.desktop, gateway, hold, options);
}
