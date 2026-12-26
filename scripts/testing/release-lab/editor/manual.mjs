import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { URL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { expect } from "@playwright/test";
import {
  EDITOR_AGENT_SCHEMA_VERSION,
  isEditorBufferSafetySnapshot,
} from "@oscharko-dev/keiko-contracts/runtime/editor-agent";
import { documentAction } from "../../../../tests/e2e/support/editor-document-actions.ts";
import {
  activateChatModel,
  E2E_CHAT_MODEL_ID,
} from "../../../../tests/e2e/support/chat-model-activation.ts";
import {
  activateWindow,
  clickWindowChromeButton,
} from "../../../../tests/e2e/support/window-chrome.ts";
import { logRows } from "../chat/draft-evidence.mjs";
import { openChat } from "../chat/session.mjs";
import { assertTheme } from "../desktop/chat.mjs";
import { startInstalledDesktop } from "../desktop/installed-desktop.mjs";
import { check, mustReject, withCaseCleanup } from "../desktop/proof.mjs";
import { holdDiagnosticSecret } from "../qualification/installed.mjs";
import { createCodingRepository, registerCodingRepository } from "../workbench/repository.mjs";
import {
  disk,
  edit,
  headers,
  hotExit,
  openEditor,
  register,
  save,
  selectDocument,
} from "./driver.mjs";

const file = "manual.ts";
const initial = "export const initial = 1;";
const marker = "editorReleaseMarker";
const draft = "export const " + marker + "   =   42;";
const endpoint = "/api/editor/agent/";
const applyLabel = "Apply to editor";
const repositoryMarker = "marker.txt";
const windowFrameSelector = 'section[data-window-id][aria-roledescription="window"]';
const manualEditorId = "human-editor";
const chatMessages = "/api/chats/messages";

async function bindRepositories(chat, roots) {
  const response = await chat.page.request.patch("/api/chats", {
    headers,
    params: { id: chat.chat.id },
    data: {
      connectedScopes: roots.map((root, index) => ({
        kind: "workspace-root",
        root,
        connectedAtMs: index + 1,
        relativePaths: [],
      })),
    },
  });
  check(response.ok(), "editor-chat-repository-admission");
  const { chat: updated } = await response.json();
  check(
    isDeepStrictEqual(updated.connectedScopes.map(({ root }) => root).sort(), [...roots].sort()),
    "editor-chat-repository-roots",
  );
  await chat.page.reload();
}

async function repositorySearchReply(page, root, action) {
  const [response] = await Promise.all([
    page.waitForResponse((response) => {
      const { pathname, searchParams } = new URL(response.url());
      return (
        pathname === "/api/files/search" &&
        response.request().method() === "GET" &&
        searchParams.get("root") === root &&
        searchParams.get("q") === "marker"
      );
    }),
    action(),
  ]);
  check(response.ok(), "editor-chat-repository-search");
  return response.json();
}

export function assertRepositorySearchRoot(reply, root) {
  check(
    Array.isArray(reply.results) &&
      reply.results.length === 1 &&
      reply.results[0].root === root &&
      reply.results[0].path === repositoryMarker,
    "editor-chat-repository-search-root",
  );
}

export function assertRepositoryReferenceRoot(title, root) {
  check(title === repositoryMarker + " - " + root, "editor-chat-repository-reference-root");
}

async function switchRepository(chat, root) {
  await chat.region.getByRole("combobox", { name: "Repository", exact: true }).click();
  await chat.page.getByRole("option", { name: basename(root), exact: true }).click();
}

export async function selectChatRepositoryFile(chat, first, second) {
  await bindRepositories(chat, [first, second]);
  await chat.composer.fill("Review @");
  const chooser = chat.region.getByRole("combobox", { name: "Repository", exact: true });
  await expect(chooser).toBeVisible();
  if ((await chooser.innerText()).trim() !== basename(first)) await switchRepository(chat, first);
  const primary = await repositorySearchReply(chat.page, first, () =>
    chat.composer.fill("Review @marker"),
  );
  assertRepositorySearchRoot(primary, first);
  const alternative = await repositorySearchReply(chat.page, second, () =>
    switchRepository(chat, second),
  );
  assertRepositorySearchRoot(alternative, second);
  await mustReject("editor-chat-repository-search-root", () =>
    assertRepositorySearchRoot(alternative, first),
  );
  const returned = await repositorySearchReply(chat.page, first, () =>
    switchRepository(chat, first),
  );
  assertRepositorySearchRoot(returned, first);
  const picker = chat.region.getByRole("list", { name: "Repository file results", exact: true });
  await picker.getByRole("button", { name: "Reference " + repositoryMarker, exact: true }).click();
  await expect(chat.composer).toHaveText("Review @" + repositoryMarker + " ");
  await expect(
    chat.region.getByRole("button", {
      name: "Remove repository reference " + repositoryMarker,
      exact: true,
    }),
  ).toBeVisible();
  await expect(picker).toHaveCount(0);
  // Both repositories hold the same marker: only the reference's title names the root it is bound to.
  const title = await chat.region.locator("li.repo-token").getAttribute("title");
  assertRepositoryReferenceRoot(title, first);
  await mustReject("editor-chat-repository-reference-root", () =>
    assertRepositoryReferenceRoot(title, second),
  );
}

async function inspectChatRepositorySearch(desktop, options) {
  const { page } = desktop;
  const home = join(options.root, "git-home");
  mkdirSync(home);
  const first = await registerCodingRepository(page, options.root, "Selected repository", home);
  const second = await registerCodingRepository(page, options.root, "Peer repository", home);
  await page.goto("/");
  await assertTheme(page, options.theme);
  await activateChatModel(page.request);
  const chat = await openChat(
    { ...desktop, projectPath: first, theme: options.theme, modelId: E2E_CHAT_MODEL_ID },
    "Repository picker",
  );
  await selectChatRepositoryFile(chat, first, second);
}

export async function chatRepositorySearch(options) {
  const desktop = await startInstalledDesktop({
    ...options,
    stateDir: join(options.root, "state"),
  });
  await withCaseCleanup(inspectChatRepositorySearch(desktop, options), () => desktop.stop());
  return { status: "passed", negativeControl: "passed" };
}

function publication(response, dirty) {
  if (!response.url().endsWith(endpoint + "snapshot")) return false;
  const data = response.request().postDataJSON();
  return (
    data.kind === "buffer-snapshot" &&
    data.snapshot.activeFile === file &&
    data.snapshot.dirtyFiles.includes(file) === dirty
  );
}

function contentFree(snapshot) {
  check(
    isEditorBufferSafetySnapshot(snapshot) && !JSON.stringify(snapshot).includes(marker),
    "editor-safety-content",
  );
}

async function published(response, root) {
  const acknowledgement = await response.json();
  check(
    response.status() === 200 && !("bridgeDecisionCapability" in acknowledgement),
    "editor-publication",
  );
  const { snapshot } = response.request().postDataJSON();
  check(
    snapshot.workspaceRoot === root &&
      snapshot.sessionId === acknowledgement.snapshot.sessionId &&
      isDeepStrictEqual(snapshot.dirtyFiles, acknowledgement.snapshot.dirtyFiles),
    "editor-safety-identity",
  );
  contentFree(snapshot);
  contentFree(acknowledgement.snapshot);
  return snapshot;
}

export async function safetyBoundary(editor, response) {
  const { root, page } = editor;
  const snapshot = await published(response, root);
  check(snapshot.dirtyFiles.length === 1, "editor-safety-owner");
  await mustReject("editor-safety-content", () => contentFree({ ...snapshot, text: draft }));
  // The same marker inside an allowed field passes the shape and must fail on its content.
  const leaked = { ...snapshot, windowId: marker };
  check(isEditorBufferSafetySnapshot(leaked), "editor-safety-control");
  await mustReject("editor-safety-content", () => contentFree(leaked));
  const sessions = await page.request.get(endpoint + "sessions");
  check(sessions.ok() && (await sessions.json()).sessions.length === 0, "editor-agent-session");
  const refused = await page.request.post(endpoint + "actions", {
    headers,
    data: {
      schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
      type: "save",
      actionId: "editor-save",
      idempotencyKey: "manual-save",
      sessionId: snapshot.sessionId,
      expectedContentHash: createHash("sha256").update(draft).digest("hex"),
    },
  });
  const { result } = await refused.json();
  check(
    refused.status() === 409 &&
      result?.status === "conflict" &&
      result.conflict?.code === "NO_ACTIVE_SESSION",
    "editor-agent-command",
  );
  check(disk(root, file) === initial, "unprompted-save");
  await expect(editor.field).toHaveText("Unsaved");
}

async function format({ page, pane }) {
  await expect(pane.locator('[data-field="formatting"]')).toHaveText("Format ready");
  await selectDocument({ page, pane });
  const formatButton = await documentAction(pane, "Format");
  await expect(
    pane.getByRole("button", { name: /Agent|Send selection to Chat|Apply to editor/iu }),
  ).toHaveCount(0);
  const [reply] = await Promise.all([
    page.waitForResponse(
      (item) =>
        item.url().endsWith(hotExit + "write") &&
        item.request().postDataJSON().snapshot.relativePath === file &&
        item.request().postDataJSON().snapshot.content !== draft,
    ),
    formatButton.click(),
  ]);
  const formatted = reply.request().postDataJSON().snapshot.content;
  const compact = (s) => s.replace(/\s+/gu, "");
  check(
    reply.ok() && !formatted.includes("   ") && compact(formatted) === compact(draft),
    "editor-format",
  );
  return formatted;
}

export async function assertNoApply(answer) {
  const actions = answer
    .getByRole("button", { name: applyLabel, exact: true })
    .or(answer.getByRole("menuitem", { name: applyLabel, exact: true }));
  check((await actions.count()) === 0, "chat-editor-apply-visible");
}

async function preferFixtureProject(page, root) {
  holdDiagnosticSecret(root);
  // The shell picks the first available favorite. This disposable profile also has
  // the recovery project, whose recency does not choose the Editor's Chat project.
  const response = await page.request.patch("/api/projects", {
    headers,
    params: { path: root },
    data: { favorite: true },
  });
  check(response.ok(), "editor-chat-project-fixture");
  const { project } = await response.json();
  check(
    project?.path === root && project.favorite && project.available,
    "editor-chat-project-fixture",
  );
}

function primaryRail(page) {
  return page.getByRole("navigation", { name: "Primary workspace navigation", exact: true });
}

function peerChatFrame(page, title) {
  return page
    .getByRole("region", { name: "Chat — " + title })
    .and(page.locator(windowFrameSelector));
}

function assertEditorPeerChat({ chat, messages }, { title, projectPath, projectChosen }) {
  const identity = {
    hasId: typeof chat?.id === "string" && chat.id.length > 0,
    titled: chat?.title === title,
    projectStored: chat?.projectPath === projectPath,
    open: chat?.status === undefined || chat.status === "open",
    modelSelected: chat?.selectedModel === E2E_CHAT_MODEL_ID,
    empty: Array.isArray(messages) && messages.length === 0,
  };
  check(Object.values(identity).every(Boolean), "editor-chat-create-identity", {
    cause: new Error(JSON.stringify({ ...identity, projectChosen })),
  });
}

async function createEditorPeerChat(page, projectPath) {
  const title = "Manual Editor";
  await primaryRail(page).getByRole("button", { name: "New chat", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New Chat window", exact: true });
  await dialog.getByPlaceholder("Name this conversation", { exact: true }).fill(title);
  const address = new URL("/api/desktop/chats", page.url()).href;
  const [reply] = await Promise.all([
    page.waitForResponse(
      (item) =>
        item.url() === address &&
        item.request().method() === "POST" &&
        item.request().postDataJSON()?.title === title,
    ),
    dialog.getByRole("button", { name: "Open Chat", exact: true }).click(),
  ]);
  check(reply.status() === 201, "editor-chat-create-status");
  const created = await reply.json();
  const intended = {
    title,
    projectPath,
    projectChosen: reply.request().postDataJSON()?.projectPath === projectPath,
  };
  assertEditorPeerChat(created, intended);
  const { chat } = created;
  await mustReject("editor-chat-create-identity", () =>
    assertEditorPeerChat({ ...created, chat: { ...chat, status: "closed" } }, intended),
  );
  holdDiagnosticSecret(chat.id);
  const region = peerChatFrame(page, title);
  await expect(region.getByRole("textbox", { name: "Chat message", exact: true })).toBeVisible();
  await closeEditorPeerChat(region);
  return chat;
}

async function closeEditorPeerChat(region) {
  const id = await region.getAttribute("data-window-id");
  check(id, "editor-chat-window-id");
  holdDiagnosticSecret(id);
  await clickWindowChromeButton(region, "Close Chat window");
  await expect(
    region.page().locator(`${windowFrameSelector}[data-window-id=${JSON.stringify(id)}]`),
  ).toHaveCount(0);
}

async function seedEditorDiff(page, chat, formatted) {
  const { id: chatId, projectPath } = chat;
  const content = [
    "```diff",
    "--- a/" + file,
    "+++ b/" + file,
    "@@ -1 +1 @@",
    "-" + formatted.trim(),
    "+export const proposed = 43;",
    "```",
  ].join("\n");
  const response = await page.request.post(chatMessages, {
    headers,
    data: { chatId, projectPath, content, role: "assistant", timestamp: Date.now() },
  });
  check(response.status() === 201, "chat-editor-fixture");
  const { message } = await response.json();
  check(
    message?.id &&
      message.chatId === chatId &&
      message.role === "assistant" &&
      message.content === content,
    "chat-editor-fixture",
  );
  return message;
}

function editorTranscriptResponse(response, origin, chat) {
  const url = new URL(response.url());
  return (
    response.request().method() === "GET" &&
    url.origin === origin &&
    url.pathname === chatMessages &&
    url.searchParams.get("chatId") === chat.id &&
    url.searchParams.get("projectPath") === chat.projectPath &&
    !url.searchParams.has("messageId")
  );
}

async function openSavedChatHistoryRow(page, chat, fixture) {
  await primaryRail(page).getByRole("button", { name: "Chat History", exact: true }).click();
  const history = page
    .getByRole("region", { name: /^Chat History/u })
    .and(page.locator(windowFrameSelector));
  await activateWindow(history);
  const row = history
    .getByRole("article", { name: chat.title, exact: true })
    .and(history.locator(`[data-chat-id=${JSON.stringify(chat.id)}][data-state="active"]`));
  const open = row.getByRole("button").filter({ has: page.getByText(chat.title, { exact: true }) });
  await expect(open).toBeVisible();
  const origin = new URL(page.url()).origin;
  const [reply] = await Promise.all([
    page.waitForResponse((response) => editorTranscriptResponse(response, origin, chat)),
    open.click(),
  ]);
  check(reply.ok(), "editor-chat-transcript-status");
  const { messages } = await reply.json();
  check(
    Array.isArray(messages) &&
      messages.length === 1 &&
      messages[0].id === fixture.id &&
      messages[0].chatId === chat.id &&
      messages[0].role === "assistant" &&
      messages[0].content === fixture.content,
    "editor-chat-transcript-identity",
  );
  return peerChatFrame(page, chat.title);
}

export async function chatSafety(session, formatted) {
  const { page, projectPath, editor } = session;
  const navigation = await page.evaluate(() => globalThis.performance.timeOrigin);
  const chat = await createEditorPeerChat(page, projectPath);
  const fixture = await seedEditorDiff(page, chat, formatted);
  await assertSavedBuffer(editor, formatted);
  const region = await openSavedChatHistoryRow(page, chat, fixture);
  const answer = region.locator('[data-role="assistant"]');
  const copy = answer.getByRole("button", { name: "Copy code block", exact: true });
  await expect(copy).toBeVisible();
  await expect(copy).toBeEnabled();
  await expect(answer.locator("pre code")).toContainText("export const proposed = 43;");
  await assertNoApply(region);
  await region.evaluate((element, label) => {
    const control = element.ownerDocument.createElement("button");
    control.textContent = label;
    control.disabled = true;
    element.append(control);
  }, applyLabel);
  await mustReject("chat-editor-apply-visible", () => assertNoApply(region));
  await verifySavedEditorWithPeer(editor, region, formatted);
  await closeEditorPeerChat(region);
  check(
    (await page.evaluate(() => globalThis.performance.timeOrigin)) === navigation,
    "editor-chat-live-workspace",
  );
}

function owningEditorFrame(area) {
  const owner = area.locator(
    'xpath=ancestor::section[@data-window-id and @aria-roledescription="window"][1]',
  );
  return owner.and(area.page().locator(`[data-window-id="${manualEditorId}"]`));
}

async function assertSavedBuffer(editor, formatted, target = owningEditorFrame(editor.area)) {
  const frame = target.and(owningEditorFrame(editor.area));
  check((await target.count()) === 1 && (await frame.count()) === 1, "editor-window-owner");
  await activateWindow(frame);
  await expect(editor.field).toHaveText("Saved");
  await expect
    .poll(async () => {
      const lines = await editor.pane.locator(".view-line").allTextContents();
      return lines.join("\n").replaceAll("\u00a0", " ").trim();
    })
    .toBe(formatted.trim());
}

async function verifySavedEditorWithPeer(editor, peer, formatted) {
  const frames = editor.page.locator(windowFrameSelector);
  const peerFrame = peer.and(frames);
  await activateWindow(peerFrame);
  await mustReject("editor-window-owner", () => assertSavedBuffer(editor, formatted, editor.area));
  await mustReject("editor-window-owner", () => assertSavedBuffer(editor, formatted, peerFrame));
  await mustReject("editor-window-owner", () => assertSavedBuffer(editor, formatted, frames));
  await assertSavedBuffer(editor, formatted);
  await expect(peerFrame).toHaveAttribute("data-top", "false");
}

async function inspectManualEditor({ page, root, theme }, bridge) {
  const folder = await register(page, root, "manual", { [file]: initial });
  await preferFixtureProject(page, folder);
  const editor = await openEditor(page, folder, theme, [file], manualEditorId);
  const [response] = await Promise.all([
    page.waitForResponse((item) => publication(item, true)),
    edit(editor, file, draft),
  ]);
  await safetyBoundary(editor, response);
  const formatted = await format(editor);
  const [clean] = await Promise.all([
    page.waitForResponse((item) => publication(item, false)),
    save(editor, file, formatted),
  ]);
  check((await published(clean, folder)).dirtyFiles.length === 0, "editor-safety-settlement");
  await (await documentAction(editor.pane, "Open file history")).click();
  await expect(editor.pane.getByRole("complementary", { name: "File history" })).toBeVisible();
  await expect(editor.pane.locator("li[data-entry-ref]").getByText("User save")).toHaveCount(1);
  await assertSavedBuffer(editor, formatted);
  await chatSafety({ page, projectPath: folder, editor }, formatted);
  check(!bridge.observed, "editor-agent-bridge");
  check(disk(folder, file) === formatted, "chat-editor-disk-changed");
  await assertSavedBuffer(editor, formatted);
}

export async function manualEditor({ desktop, root, theme }) {
  const page = await desktop.context.newPage();
  const bridge = { observed: false };
  const watchBridge = (request) => {
    if (request.url().includes(endpoint + "events")) bridge.observed = true;
  };
  desktop.context.on("request", watchBridge);
  await withCaseCleanup(inspectManualEditor({ page, root, theme }, bridge), async () => {
    desktop.context.off("request", watchBridge);
    await page.close();
  });
}

const projectRegistrationPath = "/api/projects";
const projectCorrelationHeader = "x-keiko-correlation-id";
const registerAttemptOp = "client.git-operation.attempted";
const registerSettlementOp = "client.git-operation.settled";

function repositoryDialog(page) {
  return page.getByRole("dialog", { name: "Add repository", exact: true });
}

function repositoryPathField(dialog) {
  return dialog.getByRole("textbox", { name: "Local repository path", exact: true });
}

function repositoryControl(window) {
  return window.getByRole("combobox", { name: "Repository", exact: true, includeHidden: true });
}

async function showRepositoryDialog(window) {
  await repositoryControl(window).click();
  await window.page().getByRole("option", { name: "Add repository", exact: true }).click();
  const dialog = repositoryDialog(window.page());
  await expect(repositoryPathField(dialog)).toBeFocused();
  return dialog;
}

async function submitRepositoryPath(dialog, path) {
  await repositoryPathField(dialog).fill(path);
  await dialog.getByRole("button", { name: "Open repository", exact: true }).click();
}

function matchesProjectRequest(request, address, path) {
  return (
    request.method() === "POST" &&
    request.url() === address &&
    request.postDataJSON()?.path === path
  );
}

async function verifyRepositoryReply(request, response, path, status) {
  const id = await request.headerValue(projectCorrelationHeader);
  check(
    id &&
      /^[A-Za-z0-9._-]{8,128}$/u.test(id) &&
      response.headers()[projectCorrelationHeader] === id,
    "repository-dialog-reply-correlation",
  );
  check(
    response.status() === status && response.url() === request.url(),
    "repository-dialog-reply",
  );
  const body = await response.json();
  if (status === 201) {
    check(
      body.project?.path === path && body.project.available === true,
      "repository-dialog-project",
    );
  } else {
    check(body.error?.code === "PATH_NOT_FOUND", "repository-dialog-refusal");
  }
  return id;
}

async function openInitialRepository({ page, baseURL }, root) {
  await page.getByRole("button", { name: "Git", exact: true }).click();
  const window = page.locator(`${windowFrameSelector}[aria-label^="Git"]`);
  await expect(window).toHaveCount(1);
  await activateWindow(window);
  await window.getByRole("button", { name: "Connect repository", exact: true }).click();
  const dialog = repositoryDialog(page);
  const address = baseURL + projectRegistrationPath;
  const [response] = await Promise.all([
    page.waitForResponse((response) => matchesProjectRequest(response.request(), address, root)),
    submitRepositoryPath(dialog, root),
  ]);
  await verifyRepositoryReply(response.request(), response, root, 201);
  await expect(dialog).toHaveCount(0);
  await expect(repositoryControl(window).getByText(basename(root), { exact: true })).toBeVisible();
  return window;
}

export function holdRepositoryRegistration({ page, baseURL }, attempts) {
  const address = baseURL + projectRegistrationPath;
  let unexpected = false;
  let closing = false;
  const routeProject = async (route) => {
    const request = route.request();
    if (request.method() !== "POST") return route.fallback();
    const path = request.postDataJSON()?.path;
    const attempt = attempts.get(path);
    if (!attempt || attempt.seen) {
      unexpected = true;
      return route.abort();
    }
    attempt.seen = true;
    try {
      const response = await route.fetch({ maxRedirects: 0 });
      attempt.id = await verifyRepositoryReply(request, response, path, attempt.status);
      await attempt.release.promise;
      if (closing) await route.abort();
      else await route.fulfill({ response });
    } catch (error) {
      attempt.error = error;
      await withCaseCleanup(Promise.reject(error), () => route.abort()).catch((failure) => {
        attempt.error = failure;
      });
    } finally {
      attempt.finished = true;
    }
  };
  return {
    install: () => page.route(address, routeProject),
    assertOnlyExpected: () => check(!unexpected, "repository-dialog-unexpected-creation"),
    async close() {
      closing = true;
      for (const attempt of attempts.values()) attempt.release.resolve();
      await page.unrouteAll({ behavior: "wait" });
    },
  };
}

function repositoryEvents(rows, id) {
  return rows.filter(
    (row) =>
      row.correlationId === id &&
      row.operation === "repository-register" &&
      (row.op === registerAttemptOp || row.op === registerSettlementOp),
  );
}

export function assertRepositoryDialogSettlement(rows, id, outcome) {
  const events = repositoryEvents(rows, id);
  check(
    events.length === 2 &&
      events[0].op === registerAttemptOp &&
      events[1].op === registerSettlementOp &&
      events[1].outcome === outcome &&
      events.every(({ completeness, loss }) => completeness === "complete" && loss === "none"),
    "repository-dialog-lifecycle",
  );
}

export async function verifyRepositoryDialogPhysicalWire(rows, id, outcome) {
  assertRepositoryDialogSettlement(rows, id, outcome);
  // The writer flattens operation fields before persistence. An emitter envelope cannot attest disk evidence.
  const emitterEnvelopes = repositoryEvents(rows, id).map(
    ({ operation, outcome: settlement, completeness, loss, ...envelope }) => ({
      ...envelope,
      extra: { operation, outcome: settlement, completeness, loss },
    }),
  );
  await mustReject("repository-dialog-lifecycle", () =>
    assertRepositoryDialogSettlement(emitterEnvelopes, id, outcome),
  );
}

async function awaitRepositoryAttempt(stateDir, attempt) {
  await expect.poll(() => Boolean(attempt.id || attempt.error)).toBe(true);
  if (attempt.error) throw attempt.error;
  await expect
    .poll(() => repositoryEvents(logRows(stateDir), attempt.id).map(({ op }) => op))
    .toEqual([registerAttemptOp]);
}

async function deliverRepositoryAttempt(stateDir, attempt, outcome) {
  attempt.release.resolve();
  await expect.poll(() => Boolean(attempt.finished)).toBe(true);
  if (attempt.error) throw attempt.error;
  await expect.poll(() => repositoryEvents(logRows(stateDir), attempt.id).length).toBe(2);
  assertRepositoryDialogSettlement(logRows(stateDir), attempt.id, outcome);
}

function watchRepositoryStatusRoots({ page, baseURL }) {
  const roots = new Set();
  const observe = (request) => {
    const { origin, pathname, searchParams } = new URL(request.url());
    if (origin === baseURL && pathname === "/api/git/status" && request.method() === "GET")
      roots.add(searchParams.get("root"));
  };
  page.on("request", observe);
  return { roots, close: () => page.off("request", observe) };
}

async function registeredRepositoryPaths(page) {
  const response = await page.request.get(projectRegistrationPath);
  check(response.ok(), "repository-dialog-registration-read");
  const { projects } = await response.json();
  return new Set(projects.map(({ path }) => path));
}

async function observeRepositoryDismissal({ window, stateDir, roots }, stale, replacement) {
  const dialog = await showRepositoryDialog(window);
  await submitRepositoryPath(dialog, roots.stale);
  await awaitRepositoryAttempt(stateDir, stale);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const next = await showRepositoryDialog(window);
  await submitRepositoryPath(next, roots.replacement);
  await awaitRepositoryAttempt(stateDir, replacement);
  check(stale.id !== replacement.id, "repository-dialog-duplicate-correlation");
  const projects = await registeredRepositoryPaths(window.page());
  check(
    projects.has(roots.stale) && projects.has(roots.replacement),
    "repository-dialog-registration-read",
  );
  await deliverRepositoryAttempt(stateDir, stale, "discarded-succeeded");
  await expect(repositoryPathField(next)).toHaveValue(roots.replacement);
  await expect(next.getByRole("button", { name: "Adding…", exact: true })).toBeDisabled();
  await expect(
    repositoryControl(window).getByText(basename(roots.initial), { exact: true }),
  ).toBeVisible();
  await deliverRepositoryAttempt(stateDir, replacement, "succeeded");
  await expect(next).toHaveCount(0);
  await expect(
    repositoryControl(window).getByText(basename(roots.replacement), { exact: true }),
  ).toBeVisible();
}

async function observeRepositoryRefusal({ window, stateDir, roots }, missing) {
  const dialog = await showRepositoryDialog(window);
  await submitRepositoryPath(dialog, roots.missing);
  await awaitRepositoryAttempt(stateDir, missing);
  await deliverRepositoryAttempt(stateDir, missing, "failed");
  await expect(dialog.getByRole("alert")).toHaveText("This folder does not exist.");
  await expect(repositoryPathField(dialog)).toHaveValue(roots.missing);
  await expect(dialog.getByRole("button", { name: "Open repository", exact: true })).toBeEnabled();
  await expect
    .poll(() =>
      logRows(stateDir).some(
        (row) =>
          row.op === "client.diagnostic" &&
          row.correlationId === missing.id &&
          row.gitClientOperation === "repository-register" &&
          row.gitClientOperationOutcome === "failed" &&
          row.gitClientOperationRefusal === "folder-not-found",
      ),
    )
    .toBe(true);
  check(!existsSync(roots.missing), "repository-dialog-created-missing-child");
  check(
    !(await registeredRepositoryPaths(window.page())).has(roots.missing),
    "repository-dialog-registered-missing-child",
  );
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(
    repositoryControl(window).getByText(basename(roots.replacement), { exact: true }),
  ).toBeVisible();
}

export function assertRepositoryDialogBodyFree(rows, correlations, roots) {
  const evidence = JSON.stringify(rows.filter((row) => correlations.has(row.correlationId)));
  check(
    Object.values(roots).every((root) => !evidence.includes(basename(root))),
    "repository-dialog-path-in-evidence",
  );
}

async function verifyRepositoryDialog(
  scenario,
  { stale, replacement, missing, statusReads, held },
) {
  await held.install();
  const { stateDir, roots } = scenario;
  await observeRepositoryDismissal(scenario, stale, replacement);
  await observeRepositoryRefusal(scenario, missing);
  await expect.poll(() => statusReads.roots.has(roots.replacement)).toBe(true);
  check(!statusReads.roots.has(roots.stale), "repository-dialog-discarded-root-adopted");
  held.assertOnlyExpected();
  const rows = logRows(stateDir);
  const correlations = new Set([stale.id, replacement.id, missing.id]);
  check(correlations.size === 3, "repository-dialog-duplicate-correlation");
  await verifyRepositoryDialogPhysicalWire(rows, stale.id, "discarded-succeeded");
  await mustReject("repository-dialog-lifecycle", () =>
    assertRepositoryDialogSettlement(rows, stale.id, "succeeded"),
  );
  await mustReject("repository-dialog-lifecycle", () =>
    assertRepositoryDialogSettlement(rows, replacement.id, "discarded-succeeded"),
  );
  assertRepositoryDialogBodyFree(rows, correlations, roots);
  const leaked = { correlationId: missing.id, op: "http.request.failed", path: roots.missing };
  await mustReject("repository-dialog-path-in-evidence", () =>
    assertRepositoryDialogBodyFree([...rows, leaked], correlations, roots),
  );
}

async function inspectRepositoryDialog(desktop, stateDir, roots, theme) {
  await desktop.page.goto("/");
  await assertTheme(desktop.page, theme);
  const window = await openInitialRepository(desktop, roots.initial);
  const statusReads = watchRepositoryStatusRoots(desktop);
  const stale = { status: 201, release: Promise.withResolvers() };
  const replacement = { status: 201, release: Promise.withResolvers() };
  const missing = { status: 400, release: Promise.withResolvers() };
  const held = holdRepositoryRegistration(
    desktop,
    new Map([
      [roots.stale, stale],
      [roots.replacement, replacement],
      [roots.missing, missing],
    ]),
  );
  await withCaseCleanup(
    verifyRepositoryDialog(
      { window, stateDir, roots },
      { stale, replacement, missing, statusReads, held },
    ),
    async () => {
      statusReads.close();
      await held.close();
    },
  );
}

export async function repositoryDialogLifecycle({ root, artifact, theme }) {
  const home = join(root, "git-home");
  mkdirSync(home);
  const initial = createCodingRepository(root, "Initial repository", home);
  const stale = createCodingRepository(root, "Dismissed repository", home);
  const replacement = createCodingRepository(root, "Selected repository", home);
  const roots = { initial, stale, replacement, missing: join(replacement, "missing-child") };
  const stateDir = join(root, "state");
  const configPath = join(root, "inactive-model.json");
  // The packaged server needs a configuration, but this journey starts no provider and activates no model.
  writeFileSync(
    configPath,
    JSON.stringify({
      providers: [{ modelId: "unused-release-lab-model", baseUrl: "http://127.0.0.1:9/v1" }],
      capabilities: [],
    }),
    { flag: "wx", mode: 0o600 },
  );
  const desktop = await startInstalledDesktop({
    artifact,
    stateDir,
    theme,
    configPath,
    env: { KEIKO_MODEL_UNUSED_RELEASE_LAB_MODEL_API_KEY: "inactive-release-lab-placeholder" },
  });
  await withCaseCleanup(inspectRepositoryDialog(desktop, stateDir, roots, theme), () =>
    desktop.stop(),
  );
  return { status: "passed", negativeControl: "passed" };
}
