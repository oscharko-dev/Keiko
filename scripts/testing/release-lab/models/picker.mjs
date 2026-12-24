import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { URL, URLSearchParams } from "node:url";
import {
  createDefaultChatCapability,
  toolCallingConfigurationFingerprint,
} from "@oscharko-dev/keiko-model-gateway";
import { expect } from "@playwright/test";
import { clickWindowChromeButton } from "../../../../tests/e2e/support/window-chrome.ts";
import { logRows } from "../chat/draft-evidence.mjs";
import { waitForChatTurn } from "../chat/turn-answer.mjs";
import { activate, completedReply, openChat } from "../chat/session.mjs";
import { assertTheme } from "../desktop/chat.mjs";
import { startInstalledDesktop } from "../desktop/installed-desktop.mjs";
import { check, mustReject, withCaseCleanup } from "../desktop/proof.mjs";
import { holdDiagnosticSecret } from "../qualification/installed.mjs";
import { fixtureRunState, openWorkbench } from "../workbench/chaos.mjs";
import { registerCodingRepository } from "../workbench/repository.mjs";

const headers = { "X-Keiko-CSRF": "1" };

export async function activePicker(desktop, modelId, root, theme) {
  const projectPath = join(root, "picker");
  mkdirSync(projectPath);
  const created = await desktop.page.request.post("/api/projects", {
    headers,
    data: { path: projectPath, name: "Model selection" },
  });
  check(created.ok(), "picker-project");
  const chat = await openChat({ ...desktop, modelId, projectPath, theme }, "Active deployment");
  const picker = chat.region.locator('.cmp-model [aria-haspopup="listbox"]');
  await expect(picker).toContainText(modelId);
  await picker.click();
  const menu = chat.page.getByRole("listbox");
  await expect(menu.getByText(modelId, { exact: true })).toBeVisible();
  await chat.page.keyboard.press("Escape");
  return { chat, picker, projectPath };
}

export async function rejectInactive({ chat, picker, projectPath }, modelId) {
  await chat.page.reload();
  await expect(picker).toContainText("No conversation-eligible model");
  await expect(picker).not.toContainText(modelId);
  const payload = {
    chatId: chat.chat.id,
    modelId,
    projectPath,
    content: "Synthetic stale selection",
  };
  const response = await chat.page.request.post("/api/desktop/chat", { headers, data: payload });
  check(
    response.status() === 400 &&
      (await response.json()).error.code === "CONVERSATION_MODEL_NOT_READY",
    "stale-model-accepted",
  );
  check((await chat.messages()).length === 0, "inactive-prompt-persisted");
}

const RANKED = "lab-selection-ranked-inactive";
const PRIMARY = "lab-selection-primary";
const ALTERNATE = "lab-selection-alternate";
const DEPLOYMENTS = [RANKED, PRIMARY, ALTERNATE];
export const workbenchModelProfilePath = "/api/coding-sidecar/gateway/profile";
const runtimePath = "/api/coding-workbench/runtime";
const runPath = `${runtimePath}/runs`;
const chatPath = "/api/desktop/chat/stream";
const choicePath = "/api/coding-workbench/model-choice";
const settingsPath = "/api/gateway/readiness";
const selectionPath = `${settingsPath}/selection`;
const chatTask = "Return the lab Chat selection receipt.";
const codingTask = "Return the lab Workbench selection receipt. Do not edit files or call tools.";
const chatReceipt = "LAB_CHAT_SELECTION_RECEIPT";
const codingReceipt = "LAB_WORKBENCH_SELECTION_RECEIPT";

function sendReply(reply, value, status = 200) {
  reply.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
}

async function pickerRequest(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    check(bytes <= 1_000_000, "picker-fixture-body-bound");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function requestText(message) {
  if (typeof message?.content === "string") return message.content;
  return (Array.isArray(message?.content) ? message.content : [])
    .map(({ text }) => text ?? "")
    .join("\n");
}

function pickerInference(body) {
  if (body.tools?.some(({ function: tool }) => tool?.name === "report_readiness")) return "tool";
  const prompt = requestText(body.messages?.findLast(({ role }) => role === "user"));
  if (prompt === "Reply with exactly: OK") return "basic";
  if (prompt.includes("stream-ok")) return "streaming";
  if (prompt.includes("json-ok")) return "structured";
  if (prompt === chatTask) return "chat";
  if (prompt.includes(codingTask)) return "coding";
  return "unexpected";
}

const replies = {
  basic: "OK",
  streaming: "stream-ok",
  structured: '{"status":"json-ok"}',
  chat: chatReceipt,
  coding: codingReceipt,
};

function pickerAssistant(kind) {
  if (kind !== "tool") return { role: "assistant", content: replies[kind] };
  return {
    role: "assistant",
    tool_calls: [
      {
        index: 0,
        id: "picker-fixture-tool",
        type: "function",
        function: { name: "report_readiness", arguments: '{"status":"ok"}' },
      },
    ],
  };
}

function completion(reply, body, kind) {
  const assistant = pickerAssistant(kind);
  const finish = kind === "tool" ? "tool_calls" : "stop";
  const common = { id: "picker-fixture-completion", model: body.model, created: 0 };
  const usage = { prompt_tokens: 32, completion_tokens: 8, total_tokens: 40 };
  if (!body.stream)
    return sendReply(reply, {
      ...common,
      object: "chat.completion",
      choices: [{ index: 0, message: assistant, finish_reason: finish }],
      usage,
    });
  const frame = (delta, finish_reason) =>
    JSON.stringify({
      ...common,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta, finish_reason }],
    });
  reply.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
  reply.write(`data: ${frame(assistant, null)}\n\ndata: ${frame({}, finish)}\n\n`);
  reply.end(
    `data: ${JSON.stringify({ ...common, object: "chat.completion.chunk", choices: [], usage })}\n\ndata: [DONE]\n\n`,
  );
}

function inconclusiveTool(reply) {
  sendReply(
    reply,
    { error: { code: "overloaded", message: "Disposable picker stand-in busy" } },
    503,
  );
}

async function pickerProviderRequest(request, reply, fixture) {
  check(request.headers.authorization === `Bearer ${fixture.token}`, "picker-fixture-credential");
  if (request.method === "GET" && request.url === "/v1/models") {
    fixture.calls.push({ kind: "metadata" });
    return sendReply(reply, {
      object: "list",
      data: DEPLOYMENTS.map((id) => (id === RANKED ? { id, mode: "chat" } : { id })),
    });
  }
  check(request.method === "POST" && request.url === "/v1/chat/completions", "picker-fixture-path");
  const body = await pickerRequest(request);
  const kind = pickerInference(body);
  fixture.calls.push({ modelId: body.model, kind });
  check(DEPLOYMENTS.includes(body.model) && kind !== "unexpected", "picker-fixture-inference");
  if (kind === "tool" && fixture.hold?.modelId === body.model) return fixture.hold.attach(reply);
  if (kind === "tool" && fixture.inconclusive) return inconclusiveTool(reply);
  completion(reply, body, kind);
}

function pickerToolBarrier(modelId) {
  let held;
  return {
    modelId,
    attach(reply) {
      check(held === undefined, "picker-fixture-duplicate-held-tool");
      held = reply;
    },
    isOpen: () => held !== undefined && !held.destroyed && !held.writableEnded,
    release() {
      if (this.isOpen()) inconclusiveTool(held);
    },
  };
}

async function startPickerStandIn(inconclusive) {
  const fixture = { token: randomBytes(24).toString("hex"), calls: [], failures: 0, inconclusive };
  holdDiagnosticSecret(fixture.token);
  const server = createServer((request, reply) => {
    void pickerProviderRequest(request, reply, fixture).catch(() => {
      fixture.failures++;
      request.resume();
      reply.destroy();
    });
  });
  const ready = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await ready;
  fixture.baseUrl = `http://127.0.0.1:${String(server.address().port)}/v1`;
  fixture.stop = async () => {
    fixture.hold?.release();
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  };
  return fixture;
}

function pickerProfile(path, fixture) {
  const providers = DEPLOYMENTS.map((modelId) => ({ modelId, baseUrl: fixture.baseUrl }));
  const checkedAt = fixture.inconclusive ? "2020-01-01T00:00:00.000Z" : new Date().toISOString();
  const capabilities = providers.map((provider) => ({
    ...createDefaultChatCapability(provider.modelId),
    ...(provider.modelId === RANKED ? { chatModeDeclared: true } : {}),
    contextWindow: 65_536,
    maxOutputTokens: 2_048,
    toolCalling: true,
    toolCallingVerification: {
      status: "verified",
      checkedAt,
      probe: "gateway-tool-calling-v1",
      configurationFingerprint: toolCallingConfigurationFingerprint(provider),
    },
  }));
  writeFileSync(path, JSON.stringify({ providers, capabilities }), { flag: "wx", mode: 0o600 });
  return Object.fromEntries(
    DEPLOYMENTS.map((modelId) => [
      `KEIKO_MODEL_${modelId.replaceAll("-", "_").toUpperCase()}_API_KEY`,
      fixture.token,
    ]),
  );
}

async function withPickerStandIn(options, name, inconclusive, observe) {
  const root = join(options.root, name);
  mkdirSync(root, { mode: 0o700 });
  const fixture = await startPickerStandIn(inconclusive);
  const stateDir = join(root, "state");
  const configPath = join(root, "config.json");
  const proof = await withCaseCleanup(
    checkPickerStandInSession(options, fixture, { name, root, stateDir, configPath, observe }),
    () => fixture.stop(),
  );
  const rows = logRows(stateDir);
  check(fixture.failures === 0, "picker-stand-in-rejected-request");
  check(!JSON.stringify(rows).includes(fixture.token), "picker-stand-in-log-credential");
  return { ...proof, rows, calls: fixture.calls };
}

async function checkPickerStandInSession(options, fixture, trial) {
  const { stateDir, configPath } = trial;
  const env = pickerProfile(configPath, fixture);
  const desktop = await startInstalledDesktop({ ...options, stateDir, configPath, env });
  return withCaseCleanup(checkPickerStandInPage(desktop, options, fixture, trial), () =>
    desktop.stop(),
  );
}

async function checkPickerStandInPage(desktop, options, fixture, { name, root, observe }) {
  const home = join(root, "git-home");
  mkdirSync(home, { mode: 0o700 });
  const projectPath = await registerCodingRepository(desktop.page, root, name, home);
  await desktop.page.goto("/");
  await assertTheme(desktop.page, options.theme ?? "light");
  return observe({ ...desktop, fixture, projectPath, name, artifact: options.artifact });
}

function pickerInferenceSince(fixture, offset) {
  return fixture.calls.slice(offset).filter(({ kind }) => kind !== "metadata");
}

async function pickerCatalog(page) {
  const response = await page.request.get("/api/models?settleStartup=1");
  check(response.ok(), "picker-model-catalog");
  return (await response.json()).models;
}

async function activatePickerModels({ page, fixture, artifact }) {
  const configured = await pickerCatalog(page);
  check(
    configured.length === DEPLOYMENTS.length &&
      configured.every(({ conversationReady }) => conversationReady === undefined),
    "picker-fixture-starting-models",
  );
  check(pickerInferenceSince(fixture, 0).length === 0, "picker-startup-inference");
  for (const id of [PRIMARY, ALTERNATE]) {
    const offset = fixture.calls.length;
    await activate(page, id, artifact.productVersion);
    const trace = pickerInferenceSince(fixture, offset);
    check(
      trace.some(({ kind }) => kind === "basic") && trace.every(({ modelId }) => modelId === id),
      "picker-fixture-activation-scope",
    );
  }
  const activationBoundary = fixture.calls.length;
  await clickWindowChromeButton(
    page.getByRole("region", { name: /^Settings/u }),
    "Close Settings window",
  );
  return { activationBoundary, catalog: await pickerCatalog(page) };
}

function pathIs(message, path) {
  return new URL(message.url()).pathname === path;
}

export function matchesWorkbenchModelProfile(message, modelId, mode) {
  const url = new URL(message.url());
  return (
    url.pathname === workbenchModelProfilePath &&
    url.searchParams.get("modelId") === modelId &&
    url.searchParams.get("check") === mode
  );
}

export function waitForWorkbenchModelProfile(page, modelId, mode) {
  return page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      matchesWorkbenchModelProfile(response, modelId, mode),
  );
}

async function profileProof(response) {
  const query = new URL(response.url()).searchParams;
  const correlation = response.headers()["x-keiko-correlation-id"];
  check(response.status() === 200 && correlation, "picker-profile-response");
  const { status, modelAlias, reason, verification } = await response.json();
  return {
    modelId: query.get("modelId"),
    mode: query.get("check"),
    status,
    modelAlias,
    reason,
    verification,
    correlation,
  };
}

function browserMutations(page) {
  const paths = [];
  const listener = (request) => {
    if (request.method() !== "POST") return;
    const { pathname } = new URL(request.url());
    if ([settingsPath, selectionPath, runPath].includes(pathname)) paths.push(pathname);
  };
  page.on("request", listener);
  return { paths, stop: () => page.off("request", listener) };
}

async function observeOpenWorkbench({ page, fixture, projectPath, name }, expected) {
  const offset = fixture.calls.length;
  const isMountRead = (request) =>
    request.method() === "GET" && matchesWorkbenchModelProfile(request, expected, "use");
  const request = page.waitForRequest(isMountRead);
  const [response, frame] = await Promise.all([
    page.waitForResponse(
      async (reply) => isMountRead(reply.request()) && reply.request() === (await request),
    ),
    openWorkbench({ page, repositories: new Map([[name, projectPath]]) }, name),
    request,
  ]);
  await expect(
    frame.getByRole("combobox", { name: `Coding model: ${expected}`, exact: true }),
  ).toBeVisible();
  return {
    frame,
    profile: await profileProof(response),
    traffic: pickerInferenceSince(fixture, offset),
  };
}

async function openDefaultPickerChat({ page, projectPath }) {
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  const title = "Selection receipt";
  const dialog = page.getByRole("dialog", { name: "New Chat window" });
  await dialog.getByPlaceholder("Name this conversation", { exact: true }).fill(title);
  const [created] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" && pathIs(response, "/api/desktop/chats"),
    ),
    dialog.getByRole("button", { name: "Open Chat", exact: true }).click(),
  ]);
  check(created.status() === 201, "picker-chat-create");
  const { chat, messages: initial } = await created.json();
  check(chat.projectPath === projectPath && initial.length === 0, "picker-chat-scope");
  const region = page.getByRole("region", { name: `Chat — ${title}` });
  const composer = region.getByRole("textbox", { name: "Chat message" });
  const send = region.getByRole("button", { name: "Send message", exact: true });
  const messages = async () => {
    const query = new URLSearchParams({ chatId: chat.id, projectPath });
    const response = await page.request.get(`/api/chats/messages?${query}`);
    check(response.ok(), "picker-chat-history");
    return (await response.json()).messages;
  };
  return { chat, region, composer, send, messages };
}

async function choosePickerItem(page, picker, modelId) {
  await picker.click();
  const menu = page.getByRole("listbox");
  const options = DEPLOYMENTS.map((id) => menu.getByText(id, { exact: true }));
  await expect(options[1]).toBeVisible();
  await expect(options[2]).toBeVisible();
  const offered = (await Promise.all(options.map((option) => option.isVisible())))
    .map((visible, index) => (visible ? DEPLOYMENTS[index] : null))
    .filter(Boolean);
  await menu.getByText(modelId, { exact: true }).click();
  return offered;
}

async function observeChatActivationGate(session) {
  const { page, fixture } = session;
  const before = fixture.calls.length;
  const chat = await openDefaultPickerChat(session);
  const picker = chat.region.locator('.cmp-model [aria-haspopup="listbox"]');
  await expect(picker).toContainText(PRIMARY);
  const offered = await choosePickerItem(page, picker, ALTERNATE);
  await expect(picker).toContainText(ALTERNATE);
  const pickTraffic = pickerInferenceSince(fixture, before);
  const picked = fixture.calls.length;
  await chat.composer.fill(chatTask);
  const [sent] = await Promise.all([
    waitForChatTurn(page, (request) => pathIs(request, chatPath)),
    chat.send.click(),
  ]);
  check(sent.ok(), "picker-chat-send");
  const { modelId } = sent.request().postDataJSON();
  const messages = await completedReply(chat, 1, chatReceipt);
  await clickWindowChromeButton(chat.region, "Close Chat window");
  return {
    initialModel: chat.chat.selectedModel,
    offered,
    modelId,
    pickTraffic,
    sendTraffic: pickerInferenceSince(fixture, picked),
    saved: messages.length,
  };
}

async function requestWorkbenchPick(frame, modelId) {
  const page = frame.page();
  const [response, offered, saved] = await Promise.all([
    waitForWorkbenchModelProfile(page, modelId, "1"),
    choosePickerItem(page, frame.getByRole("combobox", { name: /^Coding model/u }), modelId),
    page.waitForResponse(
      (response) => response.request().method() === "PUT" && pathIs(response, choicePath),
    ),
  ]);
  check(saved.ok() && (await saved.json()).modelId === modelId, "picker-workbench-saved-choice");
  return { offered, profile: await profileProof(response) };
}

async function requirePickerNative(page) {
  const response = await page.request.get(`${runtimePath}/readiness`, {
    params: { requestedMode: "governed-assist" },
  });
  const ready = await response.json();
  check(
    response.ok() &&
      ready.runtimeAvailable &&
      ready.toolProfile === "native" &&
      ready.runtimeVersion,
    "picker-native-runtime-required",
  );
}

function startButton(frame) {
  return frame.getByRole("button", { name: "Start coding run", exact: true });
}

function taskInstructions(frame) {
  return frame.getByRole("textbox", { name: "Task instructions", exact: true });
}

async function startOnVerifiedModel({ frame }, fixture) {
  const page = frame.page();
  await requirePickerNative(page);
  await taskInstructions(frame).fill(codingTask);
  const offset = fixture.calls.length;
  const [response] = await Promise.all([
    page.waitForResponse((item) => item.request().method() === "POST" && pathIs(item, runPath)),
    startButton(frame).click(),
  ]);
  check(response.ok(), "picker-verified-start-admission");
  const { modelId } = response.request().postDataJSON();
  const answer = await response.json();
  const { runId } = answer.snapshot ?? answer;
  check(/^run-\d+$/u.test(runId), "picker-verified-start-id");
  await expect.poll(() => fixtureRunState(page, runId)).toBe("succeeded");
  const terminal = await page.request.get(`${runPath}/${runId}`);
  const finished = await terminal.json();
  const snapshot = finished.snapshot ?? finished;
  check(
    terminal.ok() && snapshot.runId === runId && snapshot.modelId === modelId,
    "picker-verified-start-model",
  );
  const replies = frame.locator(
    'article[data-message-role="assistant"],article[data-role="assistant"]',
  );
  await expect(replies.getByText(codingReceipt, { exact: true })).toBeVisible();
  return { modelId, runId, traffic: pickerInferenceSince(fixture, offset) };
}

async function sampleActivatedPicker(session) {
  const { page, fixture } = session;
  const { catalog, activationBoundary } = await activatePickerModels(session);
  const browser = browserMutations(page);
  try {
    const chat = await observeChatActivationGate(session);
    const workbench = await observeOpenWorkbench(session, PRIMARY);
    const offset = fixture.calls.length;
    const pick = await requestWorkbenchPick(workbench.frame, ALTERNATE);
    const pickTraffic = pickerInferenceSince(fixture, offset);
    const start = await startOnVerifiedModel(workbench, fixture);
    return {
      catalog,
      activationBoundary,
      chat,
      workbench: workbench.profile,
      openTraffic: workbench.traffic,
      pick,
      pickTraffic,
      start,
      browser: browser.paths,
    };
  } finally {
    browser.stop();
  }
}

async function passiveHeldPick(page, fixture, hold) {
  await expect.poll(hold.isOpen).toBe(true);
  const offset = fixture.calls.length;
  const passive = await page.request.get(workbenchModelProfilePath, {
    params: { modelId: hold.modelId, check: "use" },
  });
  return {
    profile: await profileProof(passive),
    open: hold.isOpen(),
    traffic: pickerInferenceSince(fixture, offset),
  };
}

async function observeHeldWorkbenchPick(session, frame) {
  const { page, fixture } = session;
  const offset = fixture.calls.length;
  const hold = pickerToolBarrier(ALTERNATE);
  fixture.hold = hold;
  try {
    const [pick, passive] = await Promise.all([
      requestWorkbenchPick(frame, ALTERNATE),
      passiveHeldPick(page, fixture, hold),
    ]);
    const after = page.waitForResponse(
      async (response) =>
        response.request().method() === "GET" &&
        matchesWorkbenchModelProfile(response, ALTERNATE, null) &&
        (await response.json()).reason !== "model-verification-pending",
    );
    hold.release();
    const settled = await profileProof(await after);
    await expect(
      frame.getByRole("button", { name: "Check tool calling", exact: true }),
    ).toBeEnabled();
    return { pick, passive, settled, traffic: pickerInferenceSince(fixture, offset) };
  } finally {
    hold.release();
    fixture.hold = undefined;
  }
}

async function sampleToolPick(session) {
  await activatePickerModels(session);
  const opened = await observeOpenWorkbench(session, PRIMARY);
  const held = await observeHeldWorkbenchPick(session, opened.frame);
  const windowId = await opened.frame.evaluate((element) =>
    element
      .closest('[data-window-id][aria-roledescription="window"]')
      ?.getAttribute("data-window-id"),
  );
  check(windowId, "picker-workbench-frame-identity");
  const window = session.page.locator(
    `[aria-roledescription="window"][data-window-id=${JSON.stringify(windowId)}]`,
  );
  await clickWindowChromeButton(window, "Close Coding Workbench window");
  await expect(window).toHaveCount(0);
  const restored = await observeOpenWorkbench(session, ALTERNATE);
  return {
    opened: opened.profile,
    openTraffic: opened.traffic,
    held,
    restored: restored.profile,
    restoreTraffic: restored.traffic,
  };
}

async function readWorkbenchIdle(page) {
  const response = await page.request.get(`${runtimePath}/status`);
  check(response.ok(), "picker-start-status");
  const { runId, state } = await response.json();
  return runId === undefined && state === "idle";
}

async function startIntentRequest(frame) {
  const page = frame.page();
  const [request] = await Promise.all([
    page.waitForRequest(
      (item) =>
        (item.method() === "GET" && matchesWorkbenchModelProfile(item, PRIMARY, "1")) ||
        (item.method() === "POST" && pathIs(item, runPath)),
    ),
    startButton(frame).click(),
  ]);
  return request;
}

async function observeSwitchedStart(frame, fixture, hold, request, before) {
  const page = frame.page();
  await expect.poll(hold.isOpen).toBe(true);
  const beforeChange = pickerInferenceSince(fixture, before);
  const modelChange = await requestWorkbenchPick(frame, ALTERNATE);
  const remainedHeld = hold.isOpen();
  const original = await profileProof(await request.response());
  const notice = frame
    .getByRole("alert")
    .filter({ hasText: "The model changed while it was being checked, so no run was started" });
  await expect(notice).toBeVisible();
  await expect(taskInstructions(frame)).toHaveValue(codingTask);
  hold.release();
  // Keep the Start observer attached while the old profile moves to its settled state.
  const settled = await profileProof(
    await page.request.get(workbenchModelProfilePath, {
      params: { modelId: hold.modelId, check: "use" },
    }),
  );
  await expect(frame).toHaveAttribute("data-state", "idle");
  return {
    kind: "model-check",
    original,
    settled,
    replacement: modelChange.profile,
    remainedHeld,
    notice: true,
    draft: true,
    idle: await readWorkbenchIdle(page),
    beforeChange,
  };
}

async function sampleChangedStart({ page, fixture }, frame) {
  await requirePickerNative(page);
  const idle = await readWorkbenchIdle(page);
  check(idle, "picker-start-precondition");
  await taskInstructions(frame).fill(codingTask);
  if (await startButton(frame).isDisabled()) {
    return { kind: "start-disabled", idle, mutations: [] };
  }
  const observed = browserMutations(page);
  const before = fixture.calls.length;
  const hold = pickerToolBarrier(PRIMARY);
  fixture.hold = hold;
  try {
    const request = await startIntentRequest(frame);
    if (request.method() === "POST") {
      return { kind: "direct-start", mutations: observed.paths };
    }
    const changed = await observeSwitchedStart(frame, fixture, hold, request, before);
    return { ...changed, mutations: observed.paths, trafficBoundary: before };
  } finally {
    hold.release();
    fixture.hold = undefined;
    observed.stop();
  }
}

async function sampleWorkbenchStart(session) {
  await activatePickerModels(session);
  const { frame } = await observeOpenWorkbench(session, PRIMARY);
  return { change: await sampleChangedStart(session, frame) };
}

function bothActivated(options) {
  return options.length === 2 && options.includes(PRIMARY) && options.includes(ALTERNATE);
}

function assertVerifiedDefaults({ catalog, chat, workbench, pick }) {
  const ranked = catalog.find(({ id }) => id === RANKED);
  check(
    ranked?.chatModeDeclared === true &&
      ranked.toolCalling === true &&
      ranked.conversationReady === undefined,
    "picker-ranked-model-precondition",
  );
  check(
    chat.initialModel === PRIMARY &&
      workbench.modelId === PRIMARY &&
      workbench.modelAlias === PRIMARY &&
      workbench.verification === "verified",
    "picker-inactive-default",
  );
  check(bothActivated(chat.offered) && bothActivated(pick.offered), "picker-inactive-offered");
}

function assertNoBasicActivation(...traces) {
  check(
    traces.every((trace) => trace.every(({ kind }) => kind !== "basic")),
    "picker-unwanted-basic-check",
  );
}

function assertNoBrowserActivation(browser, rows) {
  check(
    !browser.some((path) => path === settingsPath || path === selectionPath) &&
      !rows.some(
        ({ op, probeBasis }) =>
          op === "gateway.readiness.selection" ||
          (op === "gateway.readiness.automatic.started" && probeBasis === undefined),
      ),
    "picker-browser-activation",
  );
}

function assertVerifiedWorkbenchAdmission(pick, start) {
  check(
    pick.profile.mode === "1" &&
      pick.profile.modelAlias === ALTERNATE &&
      start.runId &&
      start.modelId === ALTERNATE &&
      start.traffic.length > 0 &&
      start.traffic.every(({ modelId, kind }) => modelId === ALTERNATE && kind === "coding"),
    "picker-start-admission-deployment",
  );
}

export function assertActivatedModelAdmission(active, toolPick) {
  const { chat, openTraffic, pick, pickTraffic, start, browser } = active;
  assertVerifiedDefaults(active);
  assertNoBasicActivation(
    active.calls.slice(active.activationBoundary),
    chat.pickTraffic,
    chat.sendTraffic,
    openTraffic,
    pickTraffic,
    start.traffic,
    toolPick.openTraffic,
    toolPick.restoreTraffic,
    toolPick.held.traffic,
  );
  assertNoBrowserActivation(browser, active.rows);
  check(
    chat.pickTraffic.length === 0 && openTraffic.length === 0 && pickTraffic.length === 0,
    "picker-verified-read-inference",
  );
  check(
    chat.modelId === ALTERNATE &&
      chat.saved === 2 &&
      chat.sendTraffic.length === 1 &&
      chat.sendTraffic.every(({ modelId, kind }) => modelId === ALTERNATE && kind === "chat"),
    "picker-chat-admission-deployment",
  );
  assertVerifiedWorkbenchAdmission(pick, start);
  assertHeldWorkbenchPick(toolPick);
}

export async function rejectActivatedModelMutations(active, toolPick) {
  const stray = { modelId: ALTERNATE, kind: "basic" };
  const traces = [
    { ...active, calls: [...active.calls, stray] },
    { ...active, pickTraffic: [...active.pickTraffic, stray] },
    { ...active, start: { ...active.start, traffic: [...active.start.traffic, stray] } },
    ...["pickTraffic", "sendTraffic"].map((phase) => ({
      ...active,
      chat: { ...active.chat, [phase]: [...active.chat[phase], stray] },
    })),
  ];
  for (const trace of traces) {
    await mustReject("picker-unwanted-basic-check", () =>
      assertActivatedModelAdmission(trace, toolPick),
    );
  }
  await mustReject("picker-unwanted-basic-check", () =>
    assertActivatedModelAdmission(active, {
      ...toolPick,
      held: { ...toolPick.held, traffic: [...toolPick.held.traffic, stray] },
    }),
  );
  await mustReject("picker-inactive-offered", () =>
    assertActivatedModelAdmission(
      {
        ...active,
        chat: { ...active.chat, offered: [...active.chat.offered, RANKED] },
      },
      toolPick,
    ),
  );
}

function assertWorkbenchPickScope(rows, correlation) {
  const scope = rows.filter(
    (row) =>
      row.op === "gateway.readiness.scope" &&
      row.correlationId === correlation &&
      row.modelKind === "tool-calling",
  );
  check(
    scope.length === 1 &&
      scope[0].reason === "selection" &&
      scope[0].listedModelCount === DEPLOYMENTS.length &&
      scope[0].checkedModelCount === 1 &&
      scope[0].completeness === "complete" &&
      scope[0].loss === "none",
    "picker-held-proof-scope",
  );
}

function assertWorkbenchPassiveJoin(passive) {
  check(
    passive.open &&
      passive.profile.mode === "use" &&
      passive.profile.modelId === ALTERNATE &&
      passive.traffic.length === 0 &&
      passive.profile.reason === "model-verification-pending",
    "picker-passive-dispatched",
  );
}

function assertPassiveWorkbenchView(profile, traffic, modelId, breach) {
  check(profile.mode === "use" && profile.modelId === modelId && traffic.length === 0, breach);
}

function assertHeldWorkbenchPick({ opened, openTraffic, held, restored, restoreTraffic, rows }) {
  const { pick, passive, settled, traffic } = held;
  assertPassiveWorkbenchView(opened, openTraffic, PRIMARY, "picker-passive-open-dispatched");
  check(
    pick.profile.mode === "1" && pick.profile.modelId === ALTERNATE && bothActivated(pick.offered),
    "picker-explicit-subject",
  );
  assertWorkbenchPassiveJoin(passive);
  assertPassiveWorkbenchView(
    restored,
    restoreTraffic,
    ALTERNATE,
    "picker-restored-selection-dispatched",
  );
  check(
    traffic.every(({ kind }) => kind !== "basic"),
    "picker-held-pick-basic-probe",
  );
  check(
    pick.profile.reason === "model-verification-pending" &&
      settled.reason === "tool-calling-unverified" &&
      settled.modelId === ALTERNATE &&
      traffic.filter(({ kind }) => kind === "tool").length === 1 &&
      traffic.every(({ modelId }) => modelId === ALTERNATE),
    "picker-held-proof-subject",
  );
  assertWorkbenchPickScope(rows, pick.profile.correlation);
}

function assertOriginalStartSettled({ settled }) {
  check(
    settled.modelId === PRIMARY &&
      settled.mode === "use" &&
      settled.status === "unavailable" &&
      settled.reason === "tool-calling-unverified",
    "picker-original-start-not-settled",
  );
}

function assertChangedWorkbenchStart({ change, startRows, startCalls }) {
  check(change.kind === "model-check", "picker-start-model-check-unreachable");
  assertOriginalStartSettled(change);
  check(
    startCalls.slice(change.trafficBoundary).every(({ kind }) => kind !== "basic"),
    "picker-changed-start-basic-probe",
  );
  check(
    change.original.modelId === PRIMARY &&
      change.original.mode === "1" &&
      change.replacement.modelId === ALTERNATE &&
      change.replacement.mode === "1" &&
      change.remainedHeld,
    "picker-start-check-subject",
  );
  check(
    change.beforeChange.some(({ kind }) => kind === "tool") &&
      change.beforeChange.every(({ modelId }) => modelId === PRIMARY),
    "picker-start-check-traffic",
  );
  check(
    change.notice &&
      change.draft &&
      change.idle &&
      !change.mutations.includes(runPath) &&
      !startRows.some(({ op }) => op === "coding-runtime.run.started"),
    "picker-changed-start-created-run",
  );
}

export function assertWorkbenchModelSelection(proof) {
  assertHeldWorkbenchPick(proof);
  assertChangedWorkbenchStart(proof);
}

async function rejectWorkbenchBasicControls(proof) {
  const { held } = proof;
  await mustReject("picker-held-pick-basic-probe", () =>
    assertHeldWorkbenchPick({
      ...proof,
      held: { ...held, traffic: [...held.traffic, { modelId: ALTERNATE, kind: "basic" }] },
    }),
  );
  await mustReject("picker-changed-start-basic-probe", () =>
    assertChangedWorkbenchStart({
      ...proof,
      startCalls: [...proof.startCalls, { modelId: PRIMARY, kind: "basic" }],
    }),
  );
}

export async function rejectWorkbenchSelectionMutations(proof) {
  const { held, change } = proof;
  await rejectWorkbenchBasicControls(proof);
  await mustReject("picker-original-start-not-settled", () =>
    assertChangedWorkbenchStart({
      ...proof,
      change: { ...change, settled: { ...change.settled, reason: "model-verification-pending" } },
    }),
  );
  await mustReject("picker-passive-open-dispatched", () =>
    assertHeldWorkbenchPick({ ...proof, opened: { ...proof.opened, mode: "1" } }),
  );
  await mustReject("picker-explicit-subject", () =>
    assertHeldWorkbenchPick({
      ...proof,
      held: {
        ...held,
        pick: { ...held.pick, profile: { ...held.pick.profile, modelId: PRIMARY } },
      },
    }),
  );
  await mustReject("picker-passive-dispatched", () =>
    assertHeldWorkbenchPick({
      ...proof,
      held: {
        ...held,
        passive: { ...held.passive, traffic: [{ kind: "tool", modelId: ALTERNATE }] },
      },
    }),
  );
  await mustReject("picker-restored-selection-dispatched", () =>
    assertHeldWorkbenchPick({ ...proof, restored: { ...proof.restored, mode: "1" } }),
  );
  await mustReject("picker-changed-start-created-run", () =>
    assertChangedWorkbenchStart({
      ...proof,
      change: { ...change, mutations: [...change.mutations, runPath] },
    }),
  );
  await mustReject("picker-changed-start-created-run", () =>
    assertChangedWorkbenchStart({
      ...proof,
      change: { ...change, notice: false },
    }),
  );
}

export async function activatedModelAdmission(options) {
  const active = await withPickerStandIn(
    options,
    "picker-active-models",
    false,
    sampleActivatedPicker,
  );
  const toolPick = await withPickerStandIn(options, "picker-tool-check", true, sampleToolPick);
  assertActivatedModelAdmission(active, toolPick);
  await rejectActivatedModelMutations(active, toolPick);
  return { status: "passed", negativeControl: "passed" };
}

export async function workbenchSelection(options) {
  const pick = await withPickerStandIn(
    options,
    "picker-workbench-selection-pick",
    true,
    sampleToolPick,
  );
  const start = await withPickerStandIn(
    options,
    "picker-workbench-selection-start",
    true,
    sampleWorkbenchStart,
  );
  const proof = { ...pick, change: start.change, startRows: start.rows, startCalls: start.calls };
  assertWorkbenchModelSelection(proof);
  await rejectWorkbenchSelectionMutations(proof);
  return { status: "passed", negativeControl: "passed" };
}
