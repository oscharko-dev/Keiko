import { createHash } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join, normalize } from "node:path";
import { URL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { expect } from "@playwright/test";
import { canonicalDesktopChatTurnReferenceSeed } from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  ACTIVITY_LOG_UNKNOWN_CORRELATION_ID,
  isActivityLogCorrelationId,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { workspaceStorageArgs } from "../../../lib/workspace-storage-fixture.mjs";
import { connectedScopeFingerprint } from "../../../../packages/keiko-ui/src/app/components/desktop/hooks/workspaceScopeIdentity.ts";
import {
  check,
  failureCode,
  primaryCaseError,
  mustReject,
  parsePrivateLabConfig,
  withCaseCleanup,
} from "../desktop/proof.mjs";
import { logRows } from "../chat/draft-evidence.mjs";
import {
  answerToChatTurn,
  chatTurnClosures,
  chatTurnLeft,
  observeChatTurnPages,
  waitForChatTurn,
} from "../chat/turn-answer.mjs";
import { assertTheme, readLayout } from "../desktop/chat.mjs";
import { startInstalledDesktop } from "../desktop/installed-desktop.mjs";
import { sourcesNotice, sourcesUpdating as pendingScope } from "../desktop/notice-text.mjs";
import { mockBarrier } from "../models/mock-barrier.mjs";
import { holdDiagnosticSecret } from "../qualification/installed.mjs";
import {
  assertBodyFree,
  assertScope,
  isChatTurnRequest,
  observeChatTurns,
  observeFilesDecisions,
  trackFilesReadRoutes,
} from "./evidence.mjs";
import {
  connectFiles,
  independentSources,
  publishWorkspaceReplay,
  unboundSource,
} from "./fixture.mjs";
import { selectFilesFolder } from "./navigation.mjs";

const correlationHeader = "x-keiko-correlation-id";
const regeneratePath = "/api/desktop/chat/regenerate";

export function regeneration(control) {
  return control.bound.getByRole("button", { name: "Regenerate response", exact: true });
}

// Hold only the two explicitly armed calls through the named loopback model
// mock. Each call reaches the provider transport and can observe its own abort.
export function responseBarrier() {
  const calls = [];
  let armed = false;
  return {
    calls,
    arm: () => {
      armed = true;
    },
    intercept(request, response) {
      if (!armed) return false;
      armed = false;
      request.resume();
      const call = { cancelled: false };
      response.once("close", () => {
        call.cancelled = !response.writableEnded;
      });
      calls.push(call);
      return true;
    },
  };
}

async function send(control, prompt) {
  await control.composer.fill(prompt);
  await expect(control.send).toBeEnabled();
  await control.composer.press("Enter");
}

export async function beginResponses(controls, barrier) {
  for (const [index, control] of controls.entries()) {
    barrier.arm();
    await send(control, "Read " + basename(control.root) + ".ts and name its exported constant.");
    await expect.poll(() => barrier.calls.length).toBe(index + 1);
    await expect(
      control.bound.getByRole("button", { name: "Cancel response", exact: true }),
    ).toBeVisible();
  }
}

function isRegeneration(request, chatId) {
  return (
    request.method() === "POST" &&
    new URL(request.url()).pathname === regeneratePath &&
    request.postDataJSON()?.chatId === chatId
  );
}

function assertRegenerationHeld(count) {
  check(count === 0, "files-regeneration-escaped");
}

async function allowOneRegeneration(page, control) {
  const { chat } = control;
  await send(control, "Acknowledge this Files lab request.");
  await expect(
    control.bound.getByRole("button", { name: "Cancel response", exact: true }),
  ).toHaveCount(0);
  await expect(regeneration(control)).toBeVisible();
  const [response] = await Promise.all([
    waitForChatTurn(page, (request) => isRegeneration(request, chat.id)),
    regeneration(control).press("Enter"),
  ]);
  check(response.ok(), "files-regeneration-baseline");
  await expect(regeneration(control)).toBeVisible();
}

async function holdInitialBinding(page, control) {
  let correlationId;
  const release = Promise.withResolvers();
  await page.route(
    (url) => url.pathname === "/api/chats" && url.searchParams.get("id") === control.chat.id,
    async (route) => {
      const request = route.request();
      if (
        request.method() === "PATCH" &&
        request.postDataJSON()?.connectedScopes?.some((scope) => scope.kind === "workspace-root")
      ) {
        correlationId = request.headers()[correlationHeader];
        await release.promise;
      }
      await route.continue();
    },
  );
  return { correlationId: () => correlationId, release: release.resolve };
}

// Grounded answers deliberately hide Regenerate. During an initial, unacknowledged
// binding, the existing ordinary answer still exposes it and the admission hold must refuse it.
export async function verifyRegenerationAdmission(options) {
  const { page, stateDir, provider } = options;
  const control = await unboundSource(options);
  let dispatches = 0;
  const count = (request) => {
    if (isRegeneration(request, control.chat.id)) dispatches++;
  };
  page.on("request", count);
  await allowOneRegeneration(page, control);
  check(dispatches === 1, "files-regeneration-baseline");
  await mustReject("files-regeneration-escaped", () => assertRegenerationHeld(dispatches));
  dispatches = 0;
  const before = provider.state.count;
  const held = await holdInitialBinding(page, control);
  try {
    await connectFiles(control.files, control.bound);
    await expect.poll(held.correlationId).toBeTruthy();
    await expect(sourcesNotice(control.bound, pendingScope)).toBeVisible();
    await expect(regeneration(control)).toBeVisible();
    await regeneration(control).press("Enter");
    await expect
      .poll(() =>
        logRows(stateDir).some(
          (row) =>
            row.op === "client.files-scope.decision" &&
            row.decision === "intent-send-refused" &&
            row.correlationId === held.correlationId() &&
            row.loss === "none" &&
            row.completeness === "complete",
        ),
      )
      .toBe(true);
    assertRegenerationHeld(dispatches);
    check(provider.state.count === before, "files-regeneration-model-escaped");
  } finally {
    held.release();
    page.off("request", count);
  }
  await expect(control.bound.locator("[data-source-trigger]")).toContainText("Folder:");
  await expect(regeneration(control)).toHaveCount(0);
}

function assertOnlyFirstCancelled(calls) {
  check(calls.length === 2 && calls[0].cancelled && !calls[1].cancelled, "files-unrelated-cancel");
}

export async function firstCancellation(barrier) {
  await expect.poll(() => barrier.calls[0].cancelled).toBe(true);
  assertOnlyFirstCancelled(barrier.calls);
}

export async function secondCancellation(barrier) {
  await expect.poll(() => barrier.calls[1].cancelled).toBe(true);
  await mustReject("files-unrelated-cancel", () => assertOnlyFirstCancelled(barrier.calls));
}

const workspaceState = "/api/workspace/state";
const groundedPath = "/api/chats/messages/grounded";
const replyMarker = "KEIKO_E2E_STREAM_OK";

function enableWorkspaceSync() {
  // Match the existing installed workspace lab. WebDriver otherwise disables the real PUT and pull.
  Object.defineProperty(globalThis.navigator, "webdriver", {
    configurable: true,
    get: () => false,
  });
}

function observeProviderHold() {
  const calls = [];
  let armed = false;
  return {
    calls,
    arm: () => {
      armed = true;
    },
    intercept(_request, response) {
      if (armed) {
        const call = { closed: false, cancelled: false };
        response.once("close", () => {
          call.closed = true;
          call.cancelled = !response.writableEnded;
        });
        calls.push(call);
      }
      // mockBarrier owns the delay and can forward the same pending request on release.
      return false;
    },
  };
}

async function pairedReplayBrowser(desktop, theme) {
  const context = await desktop.browser.newContext({
    baseURL: desktop.baseURL,
    colorScheme: theme,
    locale: "en-US",
    serviceWorkers: "block",
    viewport: { width: 1440, height: 1800 },
  });
  try {
    observeChatTurnPages(context);
    await context.addInitScript(enableWorkspaceSync);
    await context.addInitScript(
      ({ origin, mode }) => {
        if (globalThis.location.origin === origin)
          globalThis.localStorage.setItem("keiko.theme", mode);
      },
      { origin: desktop.baseURL, mode: theme },
    );
    const page = await context.newPage();
    await desktop.pair(page);
    return { context, page };
  } catch (error) {
    await context.close();
    throw error;
  }
}

async function readWorkspace(page) {
  const response = await page.request.get(workspaceState);
  check(response.ok(), "files-replay-workspace");
  return (await response.json()).workspace;
}

async function readReplayChat(page, control) {
  const response = await page.request.get("/api/chats", {
    params: { id: control.chat.id, projectPath: control.root },
  });
  check(response.ok(), "files-replay-chat");
  const chat = (await response.json()).chats.find(({ id }) => id === control.chat.id);
  check(chat, "files-replay-missing-chat");
  return chat;
}

async function readReplayHistory(page, control) {
  const response = await page.request.get("/api/chats/messages", {
    params: { chatId: control.chat.id, projectPath: control.root },
  });
  check(response.ok(), "files-replay-history");
  const { messages } = await response.json();
  return projectReplayHistory(messages);
}

function projectReplayHistory(messages) {
  return messages.map(({ id, role, content, turnState, canonicalTurnRef }) => ({
    id,
    role,
    content,
    turnState,
    canonicalTurnRef,
  }));
}

function groundedChatRequest(request, control) {
  return (
    new URL(request.url()).pathname === groundedPath && isChatTurnRequest(request, control.chat.id)
  );
}

async function groundedTurn(page, control, prompt) {
  const [response] = await Promise.all([
    waitForChatTurn(page, (request) => groundedChatRequest(request, control)),
    send(control, prompt),
  ]);
  check(response.ok(), "files-replay-grounded-answer");
  await expect(
    control.bound.locator('[data-role="assistant"] .chat-msg-content').last(),
  ).toContainText(replyMarker);
}

function historyPrompt(control, turn) {
  return "Read " + basename(control.root) + ".ts and name its exported constant for " + turn + ".";
}

async function seedHistories(page, controls) {
  const histories = [];
  for (const control of controls) {
    const prompt = historyPrompt(control, "the baseline");
    await groundedTurn(page, control, prompt);
    const history = await readReplayHistory(page, control);
    check(
      history.length === 2 &&
        history[0].role === "user" &&
        history[0].content === prompt &&
        history[1].role === "assistant" &&
        history[1].content.includes(replyMarker),
      "files-replay-baseline-history",
    );
    histories.push(history);
  }
  check(
    new Set(histories.flat().map(({ id }) => id)).size === histories.flat().length,
    "files-replay-shared-history-id",
  );
  return histories;
}

function scopeDecisions(stateDir) {
  return logRows(stateDir).filter((row) => row.op === "client.files-scope.decision");
}

function scopeIdentityDigest(value) {
  check(/^gsi-v1:[0-9a-f]{64}$/u.test(value ?? ""), "files-replay-scope-identity");
  return value.slice("gsi-v1:".length);
}

function restoredEdge(workspace, control) {
  return workspace.connections.find(
    (edge) =>
      edge.boundChatWindowId === "bound" + control.suffix &&
      [edge.a, edge.b].includes("sources" + control.suffix),
  );
}

async function stableBinding({ page, stateDir, control }) {
  const { connectedScopes: scopes, groundingScopeIdentity } = await readReplayChat(page, control);
  assertScope(scopes, control.root, "workspace-root", []);
  const fingerprint = connectedScopeFingerprint(scopes[0]);
  check(fingerprint, "files-replay-fingerprint");
  let edge;
  await expect
    .poll(async () => {
      edge = restoredEdge(await readWorkspace(page), control);
      return edge?.boundScopeElided === true && edge.boundScopeFingerprint === fingerprint;
    })
    .toBe(true);
  let acknowledgement;
  await expect
    .poll(() => {
      acknowledgement = scopeDecisions(stateDir).findLast(
        (row) => row.decision === "acknowledged" && row.bindingFingerprint === fingerprint,
      );
      return acknowledgement?.correlationId;
    })
    .toBeTruthy();
  return { scopes, edge, acknowledgement: acknowledgement.correlationId, groundingScopeIdentity };
}

function watchWorkspacePull(page, matches) {
  return page.waitForResponse(
    async (response) =>
      new URL(response.url()).pathname === workspaceState &&
      response.request().method() === "GET" &&
      response.status() === 200 &&
      matches((await response.json()).workspace),
  );
}

function settings(page) {
  return page.getByRole("region", { name: /^Settings/u });
}

function replayFolder(page, control) {
  const files = page.locator('[data-window-id="sources' + control.suffix + '"]');
  return files.getByRole("textbox", {
    name: /^(?:Current folder path|Folder path — open any folder on this machine)$/u,
  });
}

export async function restoreFromPeer({ page, peer, stateDir, control, theme }, stable) {
  await peer.goto("/");
  await expect(peer.locator("html")).toHaveAttribute("data-theme", theme);
  await expect(replayFolder(peer, control)).toHaveValue(control.root);
  const peerChat = peer.locator('[data-window-id="bound' + control.suffix + '"]');
  await expect(peerChat.locator("[data-source-trigger]")).toContainText("Folder:");
  await expect(peerChat.locator('[data-role="assistant"] .chat-msg-content').last()).toContainText(
    replyMarker,
  );
  const previous = new Set(scopeDecisions(stateDir).map(({ correlationId }) => correlationId));
  const withSettings = (workspace) =>
    workspace.windows.some((window) => window.type === "settings");
  const observed = (workspace) =>
    withSettings(workspace) && isDeepStrictEqual(restoredEdge(workspace, control), stable.edge);
  await Promise.all([
    watchWorkspacePull(page, observed),
    (async () => {
      await peer.getByRole("button", { name: "Settings", exact: true }).click();
      await expect.poll(async () => observed(await readWorkspace(peer))).toBe(true);
      await page.bringToFront();
    })(),
  ]);
  await expect(settings(page)).toBeVisible();
  await expect(replayFolder(page, control)).toHaveValue(control.root);
  await expect
    .poll(() =>
      scopeDecisions(stateDir).some(
        (row) =>
          row.decision === "automatic-suppressed" &&
          row.parentCorrelationId === stable.acknowledgement &&
          !previous.has(row.correlationId) &&
          row.completeness === "complete" &&
          row.loss === "none",
      ),
    )
    .toBe(true);
  check(
    isDeepStrictEqual((await readReplayChat(page, control)).connectedScopes, stable.scopes),
    "files-replay-canonical-changed",
  );
}

export function assertNoReplayIntent(rows) {
  check(!rows.some(({ decision }) => decision === "intent-pending"), "files-replay-started-intent");
}

function scopeWrite(request, control) {
  const url = new URL(request.url());
  return (
    request.method() === "PATCH" &&
    url.pathname === "/api/chats" &&
    url.searchParams.get("id") === control.chat.id &&
    request.postDataJSON()?.connectedScopes !== undefined
  );
}

async function changeFromPeer({ page, peer, control }, stable) {
  await peer.bringToFront();
  await settings(peer).getByRole("button", { name: "Close Settings window", exact: true }).click();
  const peerFiles = peer.locator('[data-window-id="sources' + control.suffix + '"]');
  const [written] = await Promise.all([
    peer.waitForResponse(
      (response) =>
        scopeWrite(response.request(), control) &&
        response
          .request()
          .postDataJSON()
          .connectedScopes.some(
            (scope) =>
              scope.kind === "directory" && isDeepStrictEqual(scope.relativePaths, ["docs"]),
          ),
    ),
    peerFiles.locator('.tr-dir-enter[data-path="docs"]').click(),
  ]);
  check(written.ok(), "files-replay-scope-write");
  const { connectedScopes: scopes, groundingScopeIdentity } = await readReplayChat(peer, control);
  assertScope(scopes, control.root, "directory", ["docs"]);
  const fingerprint = connectedScopeFingerprint(scopes[0]);
  check(fingerprint && fingerprint !== stable.edge.boundScopeFingerprint, "files-replay-unchanged");
  await expect
    .poll(async () => restoredEdge(await readWorkspace(peer), control)?.boundScopeFingerprint)
    .toBe(fingerprint);
  await page.bringToFront();
  const correlationId = await written.request().headerValue(correlationHeader);
  check(
    correlationId && (await written.headerValue(correlationHeader)) === correlationId,
    "files-replay-scope-correlation",
  );
  return {
    correlationId,
    actualScopeDigest: scopeIdentityDigest(stable.groundingScopeIdentity),
    resultScopeDigest: scopeIdentityDigest(groundingScopeIdentity),
  };
}

function stillLive(calls) {
  check(calls.length === 1 && !calls[0].closed, "files-replay-response-cancelled");
}

async function assertActiveGrounded({ bound }, prompt) {
  await expect(bound.locator('[data-role="user"] .chat-msg-content').last()).toHaveText(prompt);
  await expect(bound.getByRole("button", { name: "Cancel response", exact: true })).toBeVisible();
}

async function holdGrounded({ page, control, provider, hold }, prompt) {
  hold.arm();
  provider.state.held = true;
  const [request] = await Promise.all([
    page.waitForRequest(
      (request) =>
        groundedChatRequest(request, control) && request.postDataJSON().content === prompt,
    ),
    send(control, prompt),
  ]);
  await expect.poll(() => provider.state.arrived && hold.calls.length === 1).toBe(true);
  await assertActiveGrounded(control, prompt);
  return request;
}

async function completeRestoredResponse({ control, provider, hold }, request) {
  stillLive(hold.calls);
  const completed = answerToChatTurn(request);
  provider.state.held = false;
  provider.release();
  check((await completed).ok(), "files-replay-incomplete-answer");
  await expect.poll(() => hold.calls[0].closed).toBe(true);
  check(!hold.calls[0].cancelled, "files-replay-response-cancelled");
  await expect(control.bound.locator('[data-role="assistant"] .chat-msg-content')).toHaveCount(2);
}

function assertPeerScopeCancellation(rows, change) {
  const { correlationId, actualScopeDigest, resultScopeDigest } = change;
  const observed = rows.filter(
    (row) => row.op === "chat.scope.update" && row.correlationId === correlationId,
  );
  const applied = observed.filter(({ outcome }) => outcome === "applied");
  const cancellations = observed.filter(({ outcome }) => outcome === "cancellation-requested");
  check(
    observed.length === 2 &&
      applied.length === 1 &&
      cancellations.length === 1 &&
      cancellations[0].cancelledGenerationCount === 1,
    "files-replay-peer-server-cancellation",
  );
  check(
    actualScopeDigest !== resultScopeDigest &&
      observed.every(
        (row) =>
          row.status === 200 &&
          row.actualScopeDigest === actualScopeDigest &&
          row.resultScopeDigest === resultScopeDigest &&
          row.loss === "none" &&
          row.completeness === "complete",
      ),
    "files-replay-peer-server-scope-identity",
  );
  return observed;
}

async function assertChangedCancellation(scenario, stable, prompt) {
  const { control, hold, stateDir } = scenario;
  const change = await changeFromPeer(scenario, stable);
  await expect.poll(() => hold.calls[0].cancelled).toBe(true);
  await mustReject("files-replay-response-cancelled", () => stillLive(hold.calls));
  await expect(
    control.bound.getByRole("button", { name: "Cancel response", exact: true }),
  ).toHaveCount(0);
  await expect(() => assertPeerScopeCancellation(logRows(stateDir), change)).toPass({
    timeout: 5000,
  });
  const observed = assertPeerScopeCancellation(logRows(stateDir), change);
  assertBodyFree(observed, [control.root, prompt], "files-replay-peer-server-content");
  await mustReject("files-replay-peer-server-cancellation", () =>
    assertPeerScopeCancellation(
      observed.filter(({ outcome }) => outcome === "applied"),
      change,
    ),
  );
}

async function heldTurnIdentity(scenario, baseline, prompt) {
  const history = await readReplayHistory(scenario.page, scenario.control);
  const submitted = history[baseline.length];
  check(
    submitted?.role === "user" &&
      submitted.content === prompt &&
      submitted.turnState === "pending" &&
      /^[a-f0-9]{64}$/u.test(submitted.canonicalTurnRef),
    "files-replay-turn-identity",
  );
  return { id: submitted.id, ref: submitted.canonicalTurnRef };
}

function assertReplayHistory(history, baseline, prompt, changed, held) {
  check(
    isDeepStrictEqual(history.slice(0, baseline.length), baseline),
    "files-replay-baseline-rewritten",
  );
  const [submitted, response] = history.slice(baseline.length);
  assertSubmittedTurn(submitted, prompt, held);
  if (changed) {
    check(
      history.length === baseline.length + 1 && submitted.turnState === "cancelled",
      "files-replay-cancelled-history",
    );
    return;
  }
  check(
    history.length === baseline.length + 2 &&
      submitted.turnState === "completed" &&
      response?.role === "assistant" &&
      response.canonicalTurnRef === held.ref &&
      response.content.includes(replyMarker),
    "files-replay-completed-history",
  );
}

function assertSubmittedTurn(submitted, prompt, held) {
  check(
    submitted?.role === "user" &&
      submitted.content === prompt &&
      submitted.id === held.id &&
      submitted.canonicalTurnRef === held.ref,
    "files-replay-turn-identity",
  );
}

async function verifyReplayHistories(
  { page, peer, stateDir },
  controls,
  baselines,
  prompt,
  changed,
  held,
) {
  const [control, other] = controls;
  const [baseline, otherBaseline] = baselines;
  await expect(async () => {
    const history = await readReplayHistory(page, control);
    assertReplayHistory(history, baseline, prompt, changed, held);
    check(
      isDeepStrictEqual(await readReplayHistory(peer, control), history),
      "files-replay-peer-history",
    );
    for (const browser of [page, peer]) {
      check(
        isDeepStrictEqual(await readReplayHistory(browser, other), otherBaseline),
        "files-replay-unrelated-history",
      );
    }
  }).toPass({ timeout: 5000 });
  assertBodyFree(
    scopeDecisions(stateDir),
    [prompt, ...controls.map(({ root }) => root)],
    "files-replay-content",
  );
}

function observeReplayRequests({ page, peer, control }) {
  const origin = new URL(page.url()).origin;
  const browsers = [page, peer];
  const captures = browsers.map((browser) => observeChatTurns(browser, control.chat.id, origin));
  const observed = {
    writes: 0,
    foreignWrites: 0,
    get dispatches() {
      return captures.flatMap((capture) =>
        capture
          .observations()
          .map(({ path, status }) => (status === "malformed" ? "malformed" : path)),
      );
    },
  };
  const count = (request) => {
    const url = new URL(request.url());
    if (url.origin !== origin || url.pathname !== "/api/chats" || request.method() !== "PATCH")
      return;
    if (request.postDataJSON()?.connectedScopes === undefined) return;
    if (url.searchParams.get("id") === control.chat.id) observed.writes++;
    else observed.foreignWrites++;
  };
  for (const browser of browsers) browser.on("request", count);
  return {
    observed,
    stop: () => {
      for (const browser of browsers) browser.off("request", count);
      for (const capture of captures) capture.stop();
    },
  };
}

function requireSingleReplayDispatch({ dispatches }) {
  check(isDeepStrictEqual(dispatches, [groundedPath]), "files-replay-duplicate-dispatch");
}

function requireRestartedHistory(before, after) {
  check(isDeepStrictEqual(after, before), "files-replay-restart-changed-history");
}

function mountedChat(page, control) {
  return page.locator('[data-window-id="bound' + control.suffix + '"]').getByRole("log");
}

function questionSelector(id) {
  return '[data-chat-question-id="' + id + '"]';
}

async function retainColdLayout(page, controls) {
  const { storageKeys } = await workspaceStorageArgs(page, null);
  await expect
    .poll(async () => {
      const windows = await readLayout(page, storageKeys.workspace);
      return controls.every(({ suffix, chat }) =>
        windows.some((window) => window.id === "bound" + suffix && window.cfg?.chatId === chat.id),
      );
    })
    .toBe(true);
  await page.goto("about:blank");
}

function coldHistoryRead(url, origin, control) {
  return (
    url.origin === origin &&
    url.pathname === "/api/chats/messages" &&
    url.searchParams.get("chatId") === control.chat.id &&
    url.searchParams.get("projectPath") === control.root &&
    url.searchParams.size === 2
  );
}

function assertHistoryIsCold(anchorCount) {
  check(anchorCount === 0, "files-replay-history-before-read");
}

async function loadColdReplay(page, origin, control, history) {
  const match = (url) => coldHistoryRead(url, origin, control);
  const gate = holdReplayRequests([page], match, "GET");
  await withCaseCleanup(
    gate.registered.then(async () => {
      const observe = page.waitForResponse(
        (response) =>
          gate.heldRequests.has(response.request()) &&
          response.status() === 200 &&
          !response.fromServiceWorker(),
      );
      const trigger = async () => {
        await page.goto("/", { waitUntil: "domcontentloaded" });
        await expect.poll(() => gate.heldRequests.size).toBeGreaterThan(0);
        const log = mountedChat(page, control);
        assertHistoryIsCold(await log.locator(".chat-turn").count());
        gate.release();
      };
      const [response] = await Promise.all([observe, trigger()]);
      requireRestartedHistory(history, projectReplayHistory((await response.json()).messages));
      const restored = mountedChat(page, control).locator(questionSelector(history[0].id));
      await expect(restored).toBeVisible();
      await mustReject("files-replay-history-before-read", async () =>
        assertHistoryIsCold(await restored.count()),
      );
    }),
    gate.close,
  );
}

async function requireMountedHistory(page, control, history) {
  const log = mountedChat(page, control);
  const users = history.filter(({ role }) => role === "user");
  await expect(log.locator(".chat-turn")).toHaveCount(users.length);
  await expect(log.locator('article[data-role="assistant"]')).toHaveCount(
    history.filter(({ role }) => role === "assistant").length,
  );
  await expect
    .poll(() =>
      log
        .locator("[data-chat-question-id]")
        .evaluateAll((anchors) =>
          anchors.map((anchor) => anchor.getAttribute("data-chat-question-id")),
        ),
    )
    .toEqual(users.map(({ id }) => id));
  for (const { id, content, turnState } of users) {
    const localQuestion = page.locator(questionSelector(id));
    const turn = log.locator(".chat-turn").filter({ has: localQuestion });
    const anchor = turn.locator(questionSelector(id));
    await expect(anchor.locator(".chat-msg-content")).toHaveText(content);
    const replies = turn.locator('article[data-role="assistant"]');
    if (turnState === "cancelled") {
      await expect(anchor.getByText("Turn cancelled", { exact: true })).toBeVisible();
      await expect(replies).toHaveCount(0);
    } else {
      await expect(anchor.getByText(/^(?:Turn cancelled|Turn failed)$/u)).toHaveCount(0);
      await expect(replies).toHaveCount(1);
      await expect(replies.locator(".chat-msg-content")).toContainText(replyMarker);
    }
  }
}

function assertUnpublishedLayout(workspace) {
  check(workspace.windows.length === 0, "files-replay-remote-layout-before-mount");
}

async function interceptReplayRoute(route, lease) {
  const request = route.request();
  try {
    if (request.method() === lease.method) {
      if (lease.paused) {
        lease.heldRequests.add(request);
        await lease.ready.promise;
      }
      await route.continue();
    } else {
      await route.fallback();
    }
  } catch (cause) {
    lease.failures.push({ request, cause });
  }
}

function expectedReplayAbort(lease, { request, cause }) {
  return (
    lease.heldRequests.has(request) &&
    request.failure()?.errorText === "net::ERR_ABORTED" &&
    cause instanceof Error &&
    cause.message === "route.continue: Route is already handled!"
  );
}

async function drainReplayRoutes(browsers, match, handler, lease) {
  await Promise.all(lease.tasks);
  const removed = await Promise.allSettled(browsers.map((page) => page.unroute(match, handler)));
  await Promise.all(lease.tasks);
  const errors = lease.failures
    .filter((failure) => !expectedReplayAbort(lease, failure))
    .map(({ cause }) => cause);
  for (const result of removed) if (result.status === "rejected") errors.push(result.reason);
  check(errors.length === 0, "files-replay-route-release", {
    cause: new AggregateError(errors, "Replay interception failed"),
  });
}

async function registerReplayRoutes(browsers, match, handler) {
  const results = await Promise.allSettled(browsers.map((page) => page.route(match, handler)));
  const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
  check(errors.length === 0, "files-replay-route-registration", {
    cause: new AggregateError(errors, "Replay interception setup failed"),
  });
}

function holdReplayRequests(browsers, match, method) {
  const lease = {
    ready: Promise.withResolvers(),
    paused: true,
    heldRequests: new Set(),
    tasks: [],
    failures: [],
    method,
  };
  const handler = (route) => {
    const task = interceptReplayRoute(route, lease);
    lease.tasks.push(task);
    return task;
  };
  const release = () => {
    lease.paused = false;
    lease.ready.resolve();
  };
  return {
    registered: registerReplayRoutes(browsers, match, handler),
    heldRequests: lease.heldRequests,
    release,
    close() {
      release();
      return drainReplayRoutes(browsers, match, handler, lease);
    },
  };
}

async function confirmIndependentLayouts(desktop, browsers, controls, before) {
  assertUnpublishedLayout(await readWorkspace(browsers[0]));
  for (const page of browsers) {
    await loadColdReplay(page, desktop.baseURL, controls[0], before[0]);
    for (const [index, control] of controls.entries()) {
      await requireMountedHistory(page, control, before[index]);
    }
    const workspace = await readWorkspace(page);
    assertUnpublishedLayout(workspace);
    await mustReject("files-replay-remote-layout-before-mount", () =>
      assertUnpublishedLayout({ ...workspace, windows: [{ type: "chat" }] }),
    );
  }
}

async function mountIndependentLayouts(desktop, browsers, controls, before) {
  const match = (url) => url.href === desktop.baseURL + workspaceState;
  const gate = holdReplayRequests(browsers, match, "PUT");
  await withCaseCleanup(
    gate.registered.then(() => confirmIndependentLayouts(desktop, browsers, controls, before)),
    gate.close,
  );
}

async function verifyRestartControls(after, baselines, prompt, changed, held) {
  const [history, unrelated] = after;
  const rewritten = history.map((row, index) =>
    index === history.length - 1 ? { ...row, id: row.id + "-replacement" } : row,
  );
  await mustReject("files-replay-restart-changed-history", () =>
    requireRestartedHistory(after, [rewritten, unrelated]),
  );
  await mustReject(
    changed ? "files-replay-completed-history" : "files-replay-cancelled-history",
    () => assertReplayHistory(history, baselines[0], prompt, !changed, held),
  );
  const replacedTurn = history.map((row, index) =>
    index === baselines[0].length ? { ...row, id: row.id + "-replacement" } : row,
  );
  await mustReject("files-replay-turn-identity", () =>
    assertReplayHistory(replacedTurn, baselines[0], prompt, changed, held),
  );
  if (!changed) {
    const incomplete = history.map((row, index) =>
      index === baselines[0].length ? { ...row, turnState: "pending" } : row,
    );
    await mustReject("files-replay-completed-history", () =>
      assertReplayHistory(incomplete, baselines[0], prompt, changed, held),
    );
  }
}

async function restoreReplayAfterRestart(desktop, proof, requests) {
  const { scenario, controls, baselines, prompt, changed, held } = proof;
  const browsers = [scenario.page, scenario.peer];
  const snapshots = () =>
    Promise.all(controls.map((control) => readReplayHistory(scenario.page, control)));
  const before = await snapshots();
  await Promise.all(browsers.map((page) => retainColdLayout(page, controls)));
  await desktop.restart();
  await desktop.pair(scenario.peer);
  await mountIndependentLayouts(desktop, browsers, controls, before);
  await verifyReplayHistories(scenario, controls, baselines, prompt, changed, held);
  requireSingleReplayDispatch(requests);
  const after = await snapshots();
  requireRestartedHistory(before, after);
  await verifyRestartControls(after, baselines, prompt, changed, held);
}

async function verifyUnchangedReplay(scenario, stable, prompt, telemetry, requests) {
  const before = telemetry.rows.length;
  await restoreFromPeer(scenario, stable);
  const replay = telemetry.rows.slice(before);
  check(
    replay.some(
      (row) =>
        row.decision === "automatic-suppressed" &&
        row.parentCorrelationId === stable.acknowledgement,
    ),
    "files-replay-client-acknowledgement",
  );
  assertNoReplayIntent(replay);
  check(requests.writes === 0, "files-replay-unexpected-scope-write");
  requireSingleReplayDispatch(requests);
  stillLive(scenario.hold.calls);
  await assertActiveGrounded(scenario.control, prompt);
}

async function proveReplay(desktop, proof, stable, telemetry, requests) {
  const { scenario, controls, baselines, prompt, changed } = proof;
  const request = await holdGrounded(scenario, prompt);
  const held = await heldTurnIdentity(scenario, baselines[0], prompt);
  await verifyUnchangedReplay(scenario, stable, prompt, telemetry, requests);
  check(
    isDeepStrictEqual(held, await heldTurnIdentity(scenario, baselines[0], prompt)),
    "files-replay-turn-identity",
  );
  if (changed) await assertChangedCancellation(scenario, stable, prompt);
  else await completeRestoredResponse(scenario, request);
  await verifyReplayHistories(scenario, controls, baselines, prompt, changed, held);
  await restoreReplayAfterRestart(desktop, { ...proof, held }, requests);
  await mustReject("files-replay-duplicate-dispatch", () =>
    requireSingleReplayDispatch({ dispatches: [...requests.dispatches, regeneratePath] }),
  );
  await mustReject("files-replay-duplicate-dispatch", () =>
    requireSingleReplayDispatch({ dispatches: ["/api/desktop/chat/stream"] }),
  );
}

async function exerciseReplay(desktop, options, provider, hold, changed) {
  const { page } = desktop;
  await page.addInitScript(enableWorkspaceSync);
  const controls = await independentSources({ page, root: options.root, theme: options.theme });
  const baselines = await seedHistories(page, controls);
  const control = controls[0];
  const { stateDir } = options;
  const stable = await stableBinding({ page, stateDir, control });
  const { context, page: peer } = await pairedReplayBrowser(desktop, options.theme);
  const scenario = { page, peer, stateDir, control, provider, hold, theme: options.theme };
  const prompt = historyPrompt(control, "the held follow-up");
  const telemetry = observeFilesDecisions(page);
  const requests = observeReplayRequests(scenario);
  const proof = { scenario, controls, baselines, prompt, changed };
  await withCaseCleanup(proveReplay(desktop, proof, stable, telemetry, requests.observed), () => {
    requests.stop();
    telemetry.stop();
    return context.close();
  });
}

async function openReplayDesktop(options, label) {
  const root = join(options.root, label);
  mkdirSync(root);
  const hold = observeProviderHold();
  const provider = await mockBarrier(join(root, "provider"), hold.intercept);
  const stateDir = join(root, "state");
  try {
    const desktop = await startInstalledDesktop({
      ...options,
      stateDir,
      configPath: provider.configPath,
    });
    return {
      desktop,
      session: { ...options, root, stateDir },
      provider,
      hold,
      stop: () => withCaseCleanup(desktop.stop(), provider.stop),
    };
  } catch (error) {
    return withCaseCleanup(Promise.reject(error), provider.stop);
  }
}

export async function groundedScopeReplay(options) {
  // The grounded endpoint is buffered. The submitted user message and Cancel response show the
  // active turn while the named loopback model is held. The installed BFF owns the final answer.
  for (const changed of [false, true]) {
    const lease = await openReplayDesktop(options, changed ? "changed" : "restored");
    await withCaseCleanup(
      exerciseReplay(lease.desktop, lease.session, lease.provider, lease.hold, changed),
      lease.stop,
    );
  }
  await groundedOwnershipGuards(options);
  return { status: "passed", negativeControl: "passed", answerMode: "buffered" };
}

const unrelatedDraft = "Keep the separate source draft";

function directoryScopeWrite(request, control) {
  return (
    scopeWrite(request, control) &&
    request
      .postDataJSON()
      .connectedScopes?.some(
        (scope) => scope.kind === "directory" && isDeepStrictEqual(scope.relativePaths, ["docs"]),
      )
  );
}

async function holdUnrelatedWrite(page, other) {
  const gate = Promise.withResolvers();
  const attempts = new Set();
  await page.route(
    (url) => url.pathname === "/api/chats" && url.searchParams.get("id") === other.chat.id,
    async (route) => {
      const request = route.request();
      if (directoryScopeWrite(request, other)) {
        attempts.add(request.headers()[correlationHeader]);
        await gate.promise;
      }
      await route.continue();
    },
  );
  return {
    attempts,
    release: gate.resolve,
    async dispose() {
      gate.resolve();
      await page.unrouteAll({ behavior: "wait" });
    },
  };
}

async function beginUnrelatedWrite(page, other, held) {
  await other.composer.fill(unrelatedDraft);
  await other.files.locator('.tr-dir-enter[data-path="docs"]').click();
  await expect.poll(() => held.attempts.size).toBeGreaterThan(0);
  check([...held.attempts].every(Boolean), "files-guard-unrelated-correlation");
  await expect
    .poll(async () => {
      const workspace = await readWorkspace(page);
      return workspace.windows.some(
        (window) =>
          window.id === "sources" + other.suffix && window.cfg.activeDirectoryPath === "docs",
      );
    })
    .toBe(true);
}

async function verifyUnrelatedHold(page, other) {
  await expect(sourcesNotice(other.bound, pendingScope)).toBeVisible();
  await expect(other.send).toHaveAttribute("aria-disabled", "true");
  await expect(other.send).toHaveAttribute("type", "button");
  await other.composer.press("Enter");
  await expect(other.composer).toHaveText(unrelatedDraft);
  assertScope(
    (await readReplayChat(page, other)).connectedScopes,
    other.root,
    "workspace-root",
    [],
  );
}

async function alteredFingerprintReplay({ page, peer, control }, stable, fingerprint) {
  check(fingerprint !== stable.edge.boundScopeFingerprint, "files-guard-identical-fingerprint");
  const observed = (workspace) => {
    const restored = restoredEdge(workspace, control);
    return (
      restored?.id === stable.edge.id &&
      restored.boundScopeElided === true &&
      restored.boundScopeFingerprint === fingerprint
    );
  };
  await Promise.all([
    watchWorkspacePull(page, observed),
    (async () => {
      const saved = await publishWorkspaceReplay(peer, (workspace) => ({
        windows: workspace.windows,
        edges: workspace.connections.map((edge) => {
          if (edge.id !== stable.edge.id) return edge;
          const { boundScopeFingerprint: _previous, ...opaque } = edge;
          return fingerprint === undefined
            ? opaque
            : { ...opaque, boundScopeFingerprint: fingerprint };
        }),
      }));
      check(observed(saved), "files-guard-fingerprint-load");
      await page.bringToFront();
    })(),
  ]);
}

function collectRefresh(page, control) {
  const ids = new Set();
  const record = (request) => {
    const url = new URL(request.url());
    if (
      request.method() !== "GET" ||
      url.pathname !== "/api/chats" ||
      url.searchParams.get("id") !== control.chat.id
    )
      return;
    const correlationId = request.headers()[correlationHeader];
    if (correlationId) ids.add(correlationId);
  };
  page.on("request", record);
  return { ids, stop: () => page.off("request", record) };
}

function assertFreshAcknowledgement(rows, refreshIds, stable) {
  const cancelled = new Set(
    rows
      .filter(
        (row) =>
          row.decision === "intent-send-cancelled" &&
          refreshIds.has(row.correlationId) &&
          row.loss === "none" &&
          row.completeness === "complete",
      )
      .map(({ correlationId }) => correlationId),
  );
  check(
    rows.some(
      (row) =>
        row.decision === "acknowledged" &&
        cancelled.has(row.correlationId) &&
        row.correlationId !== stable.acknowledgement &&
        row.bindingFingerprint === stable.edge.boundScopeFingerprint &&
        row.loss === "none" &&
        row.completeness === "complete",
    ),
    "files-guard-no-fresh-acknowledgement",
  );
}

async function verifyFreshAcknowledgement(stateDir, lookups, stable) {
  const decisions = () => scopeDecisions(stateDir);
  await expect(() => assertFreshAcknowledgement(decisions(), lookups.ids, stable)).toPass({
    timeout: 5000,
  });
  const rows = decisions();
  const stale = rows.map((row) =>
    row.decision === "acknowledged" || row.decision === "intent-send-cancelled"
      ? { ...row, correlationId: stable.acknowledgement }
      : row,
  );
  await mustReject("files-guard-no-fresh-acknowledgement", () =>
    assertFreshAcknowledgement(stale, new Set([...lookups.ids, stable.acknowledgement]), stable),
  );
  const wrongOwner = rows.map((row) =>
    row.decision === "acknowledged" ? { ...row, bindingFingerprint: "a".repeat(64) } : row,
  );
  await mustReject("files-guard-no-fresh-acknowledgement", () =>
    assertFreshAcknowledgement(wrongOwner, lookups.ids, stable),
  );
}

export async function assertOwnershipRevalidated(
  { page, peer, control, hold, stateDir },
  stable,
  fingerprint,
) {
  const telemetry = observeFilesDecisions(page);
  const lookups = collectRefresh(page, control);
  try {
    await alteredFingerprintReplay({ page, peer, control }, stable, fingerprint);
    await expect.poll(() => hold.calls[0].cancelled).toBe(true);
    await expect
      .poll(() =>
        telemetry.rows.some(
          (row) => row.decision === "intent-send-cancelled" && lookups.ids.has(row.correlationId),
        ),
      )
      .toBe(true);
    const affected = telemetry.rows.filter(({ correlationId }) => lookups.ids.has(correlationId));
    await mustReject("files-replay-started-intent", () => assertNoReplayIntent(affected));
    await mustReject("files-replay-response-cancelled", () => stillLive(hold.calls));
    await verifyFreshAcknowledgement(stateDir, lookups, stable);
    check(
      isDeepStrictEqual((await readReplayChat(page, control)).connectedScopes, stable.scopes),
      "files-guard-canonical-changed",
    );
  } finally {
    telemetry.stop();
    lookups.stop();
  }
}

async function settleUnrelatedWrite(page, other, held) {
  held.release();
  await expect(sourcesNotice(other.bound, pendingScope)).toHaveCount(0);
  await expect(other.send).toBeEnabled();
  await expect(other.composer).toHaveText(unrelatedDraft);
  assertScope((await readReplayChat(page, other)).connectedScopes, other.root, "directory", [
    "docs",
  ]);
}

async function withUnrelatedHold(scenario, other, stable, fingerprint) {
  const { page } = scenario;
  const held = await holdUnrelatedWrite(page, other);
  const dispatches = observeChatTurns(page, other.chat.id);
  try {
    await beginUnrelatedWrite(page, other, held);
    await assertOwnershipRevalidated(scenario, stable, fingerprint);
    await verifyUnrelatedHold(page, other);
    check(dispatches.observations().length === 0, "files-guard-unrelated-send-admitted");
    await settleUnrelatedWrite(page, other, held);
    check(dispatches.observations().length === 0, "files-guard-unrelated-send-admitted");
  } finally {
    dispatches.stop();
    await held.dispose();
  }
}

async function exerciseOwnershipGuard(desktop, options, provider, hold, mismatch) {
  const { page } = desktop;
  const { stateDir, theme } = options;
  await page.addInitScript(enableWorkspaceSync);
  const controls = await independentSources({ page, root: options.root, theme });
  const baselines = await seedHistories(page, controls);
  const [control, other] = controls;
  const stable = await stableBinding({ page, stateDir, control });
  const otherBinding = await stableBinding({ page, stateDir, control: other });
  const fingerprint = mismatch ? otherBinding.edge.boundScopeFingerprint : undefined;
  const { context, page: peer } = await pairedReplayBrowser(desktop, theme);
  const scenario = { page, peer, stateDir, control, provider, hold, theme };
  const requests = observeReplayRequests(scenario);
  try {
    const prompt = historyPrompt(control, "the ownership refresh");
    await holdGrounded(scenario, prompt);
    const held = await heldTurnIdentity(scenario, baselines[0], prompt);
    await withUnrelatedHold(scenario, other, stable, fingerprint);
    await verifyReplayHistories(scenario, controls, baselines, prompt, true, held);
    requireSingleReplayDispatch(requests.observed);
  } finally {
    requests.stop();
    await context.close();
  }
}

export async function groundedOwnershipGuards(options) {
  for (const mismatch of [false, true]) {
    const lease = await openReplayDesktop(
      options,
      mismatch ? "mismatched-fingerprint" : "missing-fingerprint",
    );
    await withCaseCleanup(
      exerciseOwnershipGuard(lease.desktop, lease.session, lease.provider, lease.hold, mismatch),
      lease.stop,
    );
  }
  return { status: "passed", negativeControl: "passed", answerMode: "buffered" };
}

const replayedFileDraft = "Keep the restored source draft";

function replayFileRow(control, leaf) {
  return control.files.locator('.tr-file[data-path="' + leaf + '"]');
}

async function replaySelectedFile({ page, peer, control }, stable, leaf) {
  const sourceId = "sources" + control.suffix;
  const matches = (workspace) =>
    isDeepStrictEqual(restoredEdge(workspace, control), stable.edge) &&
    workspace.windows.find(({ id }) => id === sourceId)?.cfg.activeFilePath === leaf;
  await peer.bringToFront();
  await Promise.all([
    watchWorkspacePull(page, matches),
    (async () => {
      // Reproduce a saved Files selection racing its scope ACK. The original elided edge is
      // unchanged, and the mounted browser applies this snapshot through the real workspace pull.
      const saved = await publishWorkspaceReplay(peer, ({ windows, connections }) => ({
        windows: windows.map((window) =>
          window.id === sourceId
            ? { ...window, cfg: { ...window.cfg, activeFilePath: leaf } }
            : window,
        ),
        edges: connections,
      }));
      check(matches(saved), "files-fingerprint-replay-snapshot");
      await page.bringToFront();
    })(),
  ]);
  await expect(replayFileRow(control, leaf)).toHaveAttribute("aria-selected", "true");
}

async function holdReplayedFileScope({ page, control }, stable, leaf) {
  const release = Promise.withResolvers();
  const origin = new URL(page.url()).origin;
  let captured;
  const matches = (url) =>
    url.origin === origin &&
    url.pathname === "/api/chats" &&
    url.searchParams.get("id") === control.chat.id;
  const owner = await trackFilesReadRoutes(page, matches, async (route, settle, wait) => {
    const request = route.request();
    if (!scopeWrite(request, control)) return settle((held) => held.fallback());
    check(captured === undefined, "files-fingerprint-duplicate-write");
    const body = request.postDataJSON();
    assertScope(body.connectedScopes ?? [], control.root, "files", [leaf]);
    const id = request.headers()[correlationHeader];
    check(
      id &&
        id !== stable.acknowledgement &&
        body.expectedGroundingScopeIdentity === stable.groundingScopeIdentity,
      "files-fingerprint-write-identity",
    );
    captured = { request, id };
    if (await wait(release.promise)) await settle((held) => held.continue());
  });
  return {
    release: release.resolve,
    dispose: owner.dispose,
    async pending() {
      try {
        await expect.poll(() => Boolean(captured) || owner.failed()).toBe(true);
      } catch (error) {
        check(false, "files-fingerprint-scope-write-unobserved", { cause: error });
      }
      owner.assertHealthy();
      return captured;
    },
  };
}

async function fingerprintTurn(scenario, stable, baseline, prompt) {
  const { control, stateDir } = scenario;
  const baselineClosures = await readGroundedFixtureBaseline(stateDir);
  const request = await holdGrounded(scenario, prompt);
  const held = await heldTurnIdentity(scenario, baseline, prompt);
  const { clientTurnId, expectedGroundingScopeIdentity } = request.postDataJSON();
  check(
    typeof clientTurnId === "string" &&
      clientTurnId.length > 0 &&
      expectedGroundingScopeIdentity === stable.groundingScopeIdentity,
    "files-fingerprint-turn-identity",
  );
  const reference = canonicalDesktopChatTurnReferenceSeed(control.chat.id, clientTurnId);
  check(
    createHash("sha256").update(reference).digest("hex") === held.ref,
    "files-fingerprint-turn-identity",
  );
  return { request, held, baselineClosures };
}

function replayDecisionRows(stateDir, id) {
  return scopeDecisions(stateDir).filter(
    (row) => row.correlationId === id && row.completeness === "complete" && row.loss === "none",
  );
}

async function observeReplayCancellation(
  { page, control, stateDir, hold },
  stable,
  turn,
  id,
  receipt,
) {
  receipt.stage = "provider-cancellation";
  await expect.poll(() => hold.calls.length === 1 && hold.calls[0].cancelled).toBe(true);
  receipt.stage = "browser-cancellation";
  await expect.poll(() => chatTurnLeft(turn.request)).toBe(true);
  await expect(
    control.bound.getByRole("button", { name: "Cancel response", exact: true }),
  ).toHaveCount(0);
  receipt.stage = "pending-draft";
  await expect(sourcesNotice(control.bound, pendingScope)).toBeVisible();
  await expect(control.send).toHaveAttribute("aria-disabled", "true");
  await expect(control.send).toHaveAttribute("type", "button");
  await control.composer.press("Enter");
  await expect(control.composer).toHaveText(replayedFileDraft);
  receipt.stage = "pending-journal";
  // Workspace restore can close a grounded transport before its local scope transition runs.
  // Join that close to the original turn and the new pending intent to the separate scope PATCH.
  await expect
    .poll(
      () =>
        replayDecisionRows(stateDir, id).filter(({ decision }) => decision === "intent-pending")
          .length,
    )
    .toBe(1);
  check(
    !replayDecisionRows(stateDir, id).some(
      ({ decision }) => decision === "intent-applied" || decision === "acknowledged",
    ),
    "files-fingerprint-acknowledged-early",
  );
  const before = await readReplayChat(page, control);
  check(
    before.groundingScopeIdentity === stable.groundingScopeIdentity &&
      isDeepStrictEqual(before.connectedScopes, stable.scopes),
    "files-fingerprint-scope-written-early",
  );
}

function groundedFixtureClosures(stateDir) {
  return chatTurnClosures(logRows(stateDir), groundedPath);
}

async function readGroundedFixtureBaseline(stateDir) {
  let rows;
  await expect
    .poll(() => {
      rows = groundedFixtureClosures(stateDir);
      return rows.length;
    })
    .toBe(2);
  const ids = new Set(rows.map(({ correlationId }) => correlationId));
  check(
    ids.size === rows.length &&
      rows.every((row) => row.correlationId && row.aborted === false && row.status === 200),
    "files-fingerprint-grounded-baseline",
  );
  return ids;
}

async function observeReplayedTurnClose(stateDir, turn, cancelled) {
  let matches;
  await expect
    .poll(() => {
      matches = groundedFixtureClosures(stateDir).filter(
        ({ correlationId }) => !turn.baselineClosures.has(correlationId),
      );
      return matches.length;
    })
    .toBe(1);
  const [closure] = matches;
  const supplied = turn.request.headers()[correlationHeader];
  check(
    closure.correlationId &&
      (supplied === undefined || supplied === closure.correlationId) &&
      closure.aborted === cancelled &&
      closure.status === (cancelled ? 0 : 200),
    "files-fingerprint-grounded-close",
  );
}

async function observeReplayedScopeWrite(stateDir, id, actual, result) {
  await expect
    .poll(
      () =>
        logRows(stateDir).filter(
          (row) =>
            row.op === "chat.scope.update" &&
            row.correlationId === id &&
            row.outcome === "applied" &&
            row.status === 200 &&
            row.expectedScopeDigest === actual &&
            row.actualScopeDigest === actual &&
            row.resultScopeDigest === result &&
            row.completeness === "complete" &&
            row.loss === "none",
        ).length,
    )
    .toBe(1);
}

async function acceptReplayedFileScope({ page, stateDir, control }, stable, leaf, wire, attempt) {
  const [response] = await Promise.all([
    page.waitForResponse((reply) => reply.request() === attempt.request),
    Promise.resolve().then(() => wire.release()),
  ]);
  check(
    response.ok() && response.headers()[correlationHeader] === attempt.id,
    "files-fingerprint-write-refused",
  );
  const chat = await readReplayChat(page, control);
  assertScope(chat.connectedScopes, control.root, "files", [leaf]);
  const fingerprint = connectedScopeFingerprint(chat.connectedScopes[0]);
  check(
    fingerprint && fingerprint !== stable.edge.boundScopeFingerprint,
    "files-fingerprint-ack-unchanged",
  );
  await observeReplayedScopeWrite(
    stateDir,
    attempt.id,
    scopeIdentityDigest(stable.groundingScopeIdentity),
    scopeIdentityDigest(chat.groundingScopeIdentity),
  );
  await expect
    .poll(() => {
      const rows = replayDecisionRows(stateDir, attempt.id);
      return (
        rows.some(
          ({ decision, bindingFingerprint }) =>
            decision === "acknowledged" && bindingFingerprint === fingerprint,
        ) && rows.some(({ decision }) => decision === "intent-applied")
      );
    })
    .toBe(true);
  await expect(control.bound.locator("[data-source-trigger]")).toContainText("File: " + leaf);
  await expect(control.composer).toHaveText(replayedFileDraft);
  await expect(control.send).toBeEnabled();
  return { chat, fingerprint };
}

function replayScopeOutcome(scenario, stable, current, requests) {
  return {
    cancelled: scenario.hold.calls.length === 1 && scenario.hold.calls[0].cancelled,
    writes: requests.writes,
    before: scopeIdentityDigest(stable.groundingScopeIdentity),
    after: scopeIdentityDigest(current.groundingScopeIdentity),
  };
}

export function assertSameFingerprintScopeMutation({ cancelled, writes, before, after }) {
  check(cancelled === true && writes === 1 && before !== after, "files-fingerprint-scope-change");
}

async function observeChangedReplay({ scenario, stable, turn, leaf, prompt, wire, receipt }) {
  await replaySelectedFile(scenario, stable, leaf);
  receipt.stage = "scope-write";
  const attempt = await wire.pending();
  await observeReplayCancellation(scenario, stable, turn, attempt.id, receipt);
  receipt.stage = "server-cancellation";
  await observeReplayedTurnClose(scenario.stateDir, turn, true);
  receipt.stage = "scope-settlement";
  const { chat, fingerprint } = await acceptReplayedFileScope(
    scenario,
    stable,
    leaf,
    wire,
    attempt,
  );
  receipt.stage = "persisted-edge";
  await expect
    .poll(async () => {
      const edge = restoredEdge(await readWorkspace(scenario.page), scenario.control);
      return edge?.id === stable.edge.id && edge.boundScopeFingerprint === fingerprint;
    })
    .toBe(true);
  assertBodyFree(
    logRows(scenario.stateDir).filter(({ correlationId }) => correlationId === attempt.id),
    [
      scenario.control.root,
      leaf,
      prompt,
      replayedFileDraft,
      `export const ${basename(scenario.control.root)} = true;`,
    ],
    "files-fingerprint-evidence-content",
  );
  return chat;
}

export async function proveSameFingerprintScopeChange(
  scenario,
  stable,
  turn,
  leaf,
  prompt,
  requests,
  receipt,
) {
  await scenario.control.composer.fill(replayedFileDraft);
  const wire = await holdReplayedFileScope(scenario, stable, leaf);
  const chat = await withCaseCleanup(
    observeChangedReplay({ scenario, stable, turn, leaf, prompt, wire, receipt }),
    wire.dispose,
  );
  assertSameFingerprintScopeMutation(replayScopeOutcome(scenario, stable, chat, requests));
}

export async function rejectUnchangedFingerprintScope(
  scenario,
  stable,
  turn,
  prompt,
  leaf,
  requests,
) {
  const telemetry = observeFilesDecisions(scenario.page);
  try {
    await verifyUnchangedReplay(scenario, stable, prompt, telemetry, requests);
    await expect(replayFileRow(scenario.control, leaf)).toHaveAttribute("aria-selected", "false");
    await completeRestoredResponse(scenario, turn.request);
    const chat = await readReplayChat(scenario.page, scenario.control);
    const observed = replayScopeOutcome(scenario, stable, chat, requests);
    check(
      !observed.cancelled && observed.writes === 0 && observed.before === observed.after,
      "files-fingerprint-control-changed",
    );
    await mustReject("files-fingerprint-scope-change", () =>
      assertSameFingerprintScopeMutation(observed),
    );
  } finally {
    telemetry.stop();
  }
}

async function verifySameFingerprintReplay(
  scenario,
  controls,
  baselines,
  stable,
  requests,
  receipt,
) {
  const { control, stateDir } = scenario;
  const other = controls[1];
  const { connectedScopes: otherScopes, groundingScopeIdentity: otherIdentity } =
    await readReplayChat(scenario.page, other);
  assertScope(otherScopes, other.root, "workspace-root", []);
  const leaf = basename(control.root) + ".ts";
  await expect(replayFileRow(control, leaf)).toHaveAttribute("aria-selected", "false");
  const prompt = historyPrompt(control, "the restored file-selection test");
  receipt.stage = "generation";
  const turn = await fingerprintTurn(scenario, stable, baselines[0], prompt);
  const changed = receipt.arm === "changed";
  receipt.stage = "replay";
  if (changed)
    await proveSameFingerprintScopeChange(scenario, stable, turn, leaf, prompt, requests, receipt);
  else await rejectUnchangedFingerprintScope(scenario, stable, turn, prompt, leaf, requests);
  receipt.stage = "history";
  if (!changed) await observeReplayedTurnClose(stateDir, turn, false);
  await verifyReplayHistories(scenario, controls, baselines, prompt, changed, turn.held);
  const otherChat = await readReplayChat(scenario.peer, other);
  check(
    requests.foreignWrites === 0 &&
      otherChat.groundingScopeIdentity === otherIdentity &&
      isDeepStrictEqual(otherChat.connectedScopes, otherScopes),
    "files-fingerprint-unrelated-scope-changed",
  );
  requireSingleReplayDispatch(requests);
  assertBodyFree(
    scopeDecisions(stateDir),
    [leaf, `export const ${basename(control.root)} = true;`, replayedFileDraft],
    "files-fingerprint-evidence-content",
  );
}

// A cleanup that fails after a passed case arrives as a plain error, so the receipt records it.
async function recordedCleanup(receipt, cleanup) {
  try {
    await cleanup();
  } catch (error) {
    receipt.cleanupFailed = true;
    throw error;
  }
}

async function exerciseSameFingerprintReplay({ desktop, session, provider, hold }, receipt) {
  const { page } = desktop;
  const { stateDir, theme, root } = session;
  await page.addInitScript(enableWorkspaceSync);
  const controls = await independentSources({ page, root, theme });
  const baselines = await seedHistories(page, controls);
  const [control] = controls;
  const stable = await stableBinding({ page, stateDir, control });
  const { context, page: peer } = await pairedReplayBrowser(desktop, theme);
  const scenario = { page, peer, stateDir, control, provider, hold, theme };
  const requests = observeReplayRequests(scenario);
  await withCaseCleanup(
    verifySameFingerprintReplay(scenario, controls, baselines, stable, requests.observed, receipt),
    () => {
      receipt.dispatches = requests.observed.dispatches.length;
      receipt.writes = requests.observed.writes;
      receipt.foreignWrites = requests.observed.foreignWrites;
      receipt.providerCalls = hold.calls.length;
      receipt.providerCancelled = hold.calls.filter(({ cancelled }) => cancelled).length;
      requests.stop();
      return recordedCleanup(receipt, () => context.close());
    },
  );
}

async function sameFingerprintTrial(options, receipt) {
  const lease = await openReplayDesktop(options, "same-fingerprint-" + receipt.arm);
  await withCaseCleanup(exerciseSameFingerprintReplay(lease, receipt), () =>
    recordedCleanup(receipt, lease.stop),
  );
}

function sameFingerprintResult(receipt, result) {
  if (result.status === "fulfilled") return { ...receipt, status: "passed" };
  const cleanupFailed =
    receipt.cleanupFailed === true || primaryCaseError(result.reason) !== result.reason;
  return { ...receipt, status: "failed", code: failureCode(result.reason), cleanupFailed };
}

export async function installedFilesSameFingerprintScopeChange(options) {
  const unchanged = { arm: "unchanged", stage: "setup" };
  const changed = { arm: "changed", stage: "setup" };
  const [control] = await Promise.allSettled([sameFingerprintTrial(options, unchanged)]);
  const [scopeChange] = await Promise.allSettled([sameFingerprintTrial(options, changed)]);
  const outcomes = [
    sameFingerprintResult(unchanged, control),
    sameFingerprintResult(changed, scopeChange),
  ];
  const failure = outcomes.find(({ status }) => status === "failed");
  if (failure) {
    const reasons = [control, scopeChange].flatMap(({ reason }) => reason ?? []);
    const cause = new AggregateError(reasons, JSON.stringify(outcomes));
    Reflect.deleteProperty(cause, "stack");
    try {
      check(false, failure.code, { cause });
    } catch (error) {
      Reflect.deleteProperty(error, "stack");
      throw error;
    }
  }
  return { status: "passed", negativeControl: "passed", answerMode: "buffered" };
}

const filesCreationTitle = "Files creation admission";
const filesCreationPath = "/api/desktop/chats";
const filesCreationEntry = "creation-witness.ts";
const filesCreationSource = "export const creationWitness = true;\n";
const filesCreationRefusal = "Open a ready chat window before connecting a source.";
// A refusal that cannot work yet is a calm notice, not an alert (design-system/messages.html).
const filesCreationNotice = (page) =>
  page.locator("[data-connection-notice]").filter({ hasText: filesCreationRefusal });
export const filesCreationEdgeSelector = 'path.conn-path[id^="conn-path-"]:not(.conn-temp)';

function filesCreationCorrelation(value) {
  return isActivityLogCorrelationId(value) && value !== ACTIVITY_LOG_UNKNOWN_CORRELATION_ID;
}

async function prepareFilesCreation({ desktop, session, provider }) {
  const { page } = desktop;
  const directory = join(session.root, "project", "source");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(join(directory, filesCreationEntry), filesCreationSource, {
    flag: "wx",
    mode: 0o600,
  });
  const projectPath = realpathSync(join(directory, ".."));
  const sourcePath = realpathSync(directory);
  for (const value of [projectPath, sourcePath, filesCreationTitle]) holdDiagnosticSecret(value);
  const headers = { "X-Keiko-CSRF": "1" };
  const project = await page.request.post("/api/projects", {
    headers,
    data: { path: projectPath, name: filesCreationTitle },
  });
  check(project.ok(), "files-create-fixture-project");
  check(provider.state.count === 0, "files-create-startup-inference");
  const activation = await page.request.post("/api/gateway/readiness", {
    headers,
    data: { modelId: provider.modelId, options: { probes: ["chat"] } },
  });
  const readinessInferences = provider.state.count;
  check(activation.ok() && readinessInferences === 1, "files-create-readiness-inference");
  await page.goto("/");
  await assertTheme(page, session.theme);
  const files = await selectFilesFolder(page, sourcePath, filesCreationEntry, projectPath);
  check(provider.state.count === readinessInferences, "files-create-preflight-inference");
  return { page, files, projectPath, sourcePath, readinessInferences };
}

async function committedFilesCreation(response, projectPath) {
  const correlation = response.headers()[correlationHeader];
  check(
    response.status() === 201 && filesCreationCorrelation(correlation),
    "files-create-uncommitted",
  );
  const { chat, messages } = parsePrivateLabConfig(await response.text(), "files-create-reply");
  check(
    typeof chat?.id === "string" &&
      chat.id.length > 0 &&
      typeof chat.projectPath === "string" &&
      normalize(chat.projectPath) === projectPath &&
      chat.title === filesCreationTitle &&
      Array.isArray(messages) &&
      messages.length === 0,
    "files-create-committed-owner",
  );
  return { chat, correlation };
}

async function holdCommittedFilesCreation(page, projectPath, origin) {
  let captured;
  let attempts = 0;
  const release = Promise.withResolvers();
  const owner = await trackFilesReadRoutes(
    page,
    (url) => url.origin === origin && url.pathname === filesCreationPath && url.search === "",
    async (route, settle, wait) => {
      const request = route.request();
      if (request.method() !== "POST") return settle((held) => held.fallback());
      attempts++;
      check(attempts === 1, "files-create-duplicate-request");
      const input = parsePrivateLabConfig(request.postData(), "files-create-request");
      check(
        typeof input.projectPath === "string" &&
          normalize(input.projectPath) === projectPath &&
          input.title === filesCreationTitle &&
          typeof input.creationRequestId === "string" &&
          input.creationRequestId.length > 0,
        "files-create-request-owner",
      );
      const response = await route.fetch({ maxRedirects: 0 });
      try {
        captured = { request, ...(await committedFilesCreation(response, projectPath)) };
        holdDiagnosticSecret(captured.chat.id);
        if (await wait(release.promise)) await settle((held) => held.fulfill({ response }));
      } finally {
        await response.dispose();
      }
    },
  );
  return {
    ...owner,
    captured: () => captured,
    attempts: () => attempts,
    release: release.resolve,
  };
}

async function openPendingFilesChat(page, creation) {
  await page
    .getByRole("navigation", { name: "Primary workspace navigation", exact: true })
    .getByRole("button", { name: "New chat", exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: "New Chat window", exact: true });
  await dialog.getByPlaceholder("Name this conversation", { exact: true }).fill(filesCreationTitle);
  await dialog.getByRole("button", { name: "Open Chat", exact: true }).click();
  await expect.poll(() => Boolean(creation.captured()) || creation.failed()).toBe(true);
  creation.assertHealthy();
  const pending = page
    .locator('section[data-window-id][aria-roledescription="window"]')
    .filter({ has: page.locator('[data-chat-bind="opening"]') });
  await expect(pending).toBeVisible();
  const windowId = await pending.getAttribute("data-window-id");
  check(windowId, "files-create-window");
  return page.locator(`section[data-window-id=${JSON.stringify(windowId)}]`);
}

function observeFilesCreationWrites(page, origin) {
  const requests = [];
  const observe = (request) => {
    const url = new URL(request.url());
    if (url.origin !== origin || url.pathname !== "/api/chats" || request.method() !== "PATCH")
      return;
    try {
      const body = request.postDataJSON() ?? {};
      if (Object.hasOwn(body, "connectedScopes") || Object.hasOwn(body, "connectedScope"))
        requests.push(request);
    } catch {
      requests.push(request);
    }
  };
  page.on("request", observe);
  return { requests, stop: () => page.off("request", observe) };
}

export function assertFilesCreationBindRefused({ writes, edges, scopes }) {
  check(writes === 0 && edges === 0 && scopes === 0, "files-create-bind-not-refused");
}

export function observeFilesCreationEdges(root, selector) {
  const view = root.ownerDocument.defaultView;
  const containsEdge = (node) =>
    node instanceof view.Element &&
    (node.matches(selector) || node.querySelector(selector) !== null);
  let published = containsEdge(root);
  // The installed layer mounts a keyed SVG path for each edge. Retain even a path whose whole
  // group was removed before the observer delivered its first callback.
  const consume = (records) => {
    published ||= records.some(({ addedNodes, removedNodes }) =>
      [...addedNodes, ...removedNodes].some(containsEdge),
    );
  };
  const observer = new view.MutationObserver(consume);
  observer.observe(root, { childList: true, subtree: true });
  return {
    published() {
      consume(observer.takeRecords());
      return published;
    },
    stop() {
      observer.disconnect();
    },
  };
}

export function matchesFilesCreationEdge(paths, expectedId) {
  const [path] = paths;
  return (
    paths.length === 1 && path.id === expectedId && path.getAttribute("d")?.startsWith("M") === true
  );
}

async function filesCreationEdgeIdentity(files, bound) {
  const [from, to] = await Promise.all([
    files.getAttribute("data-window-id"),
    bound.getAttribute("data-window-id"),
  ]);
  check(from && to && from !== to, "files-create-edge-endpoints");
  const id = `conn-path-${from}~${to}`;
  for (const value of [from, to, id]) holdDiagnosticSecret(value);
  return id;
}

async function readFilesCreationBindState({ page, control, wire, edgeHistory }) {
  const { connectedScopes } = await readReplayChat(page, control);
  return {
    writes: wire.requests.length,
    edges: Number(await edgeHistory.evaluate((observation) => observation.published())),
    scopes: (connectedScopes ?? []).length,
  };
}

async function observeCreationRefusal(stateDir) {
  await expect
    .poll(() => {
      const rows = scopeDecisions(stateDir);
      const pending = rows.filter(({ decision }) => decision === "intent-pending");
      if (pending.length !== 1 || !filesCreationCorrelation(pending[0].correlationId)) return false;
      const attempt = rows.filter(
        ({ correlationId }) => correlationId === pending[0].correlationId,
      );
      return (
        attempt.length === 2 &&
        attempt.some(({ decision }) => decision === "released") &&
        attempt.every(({ loss, completeness }) => loss === "none" && completeness === "complete")
      );
    })
    .toBe(true);
}

export async function provePendingFilesCreationAdmission(scenario) {
  const { page, files, bound, stateDir, control, creation } = scenario;
  const opening = bound.locator('[data-chat-bind="opening"]');
  await expect(opening).toBeVisible();
  const committed = await readReplayChat(page, control);
  check(
    committed.id === control.chat.id &&
      committed.title === filesCreationTitle &&
      (committed.connectedScopes ?? []).length === 0,
    "files-create-canonical-owner",
  );
  await connectFiles(files, bound);
  await expect(filesCreationNotice(page)).toBeVisible();
  await observeCreationRefusal(stateDir);
  await expect(opening).toBeVisible();
  check(creation.captured().request.failure() === null, "files-create-reply-closed-early");
  const pending = await readFilesCreationBindState(scenario);
  assertFilesCreationBindRefused(pending);
  return pending;
}

async function releaseExactFilesCreation({ page, bound, control, creation }) {
  const { request, correlation } = creation.captured();
  const [delivered] = await Promise.all([
    page.waitForResponse((response) => response.request() === request),
    Promise.resolve().then(() => creation.release()),
  ]);
  const confirmed = await committedFilesCreation(delivered, control.root);
  check(
    confirmed.correlation === correlation && confirmed.chat.id === control.chat.id,
    "files-create-reply-changed",
  );
  await expect(bound.locator('[data-chat-bind="opening"]')).toHaveCount(0);
  await expect(bound.getByRole("textbox", { name: "Chat message", exact: true })).toBeVisible();
}

function assertFilesCreationScope(scopes, root) {
  assertScope(
    (scopes ?? []).map((scope) => ({ ...scope, root: normalize(scope.root) })),
    root,
    "workspace-root",
    [],
  );
}

async function writeSettledFilesCreationScope({ page, bound, files, control, sourcePath, wire }) {
  const [written] = await Promise.all([
    page.waitForResponse((response) => wire.requests.includes(response.request())),
    connectFiles(files, bound),
  ]);
  const request = written.request();
  const correlation = request.headers()[correlationHeader];
  check(
    new URL(request.url()).searchParams.get("id") === control.chat.id &&
      written.ok() &&
      filesCreationCorrelation(correlation) &&
      written.headers()[correlationHeader] === correlation,
    "files-create-scope-reply",
  );
  const { connectedScopes: requested } = parsePrivateLabConfig(
    request.postData(),
    "files-create-scope-request",
  );
  assertFilesCreationScope(requested, sourcePath);
  const { connectedScopes } = await readReplayChat(page, control);
  assertFilesCreationScope(connectedScopes, sourcePath);
  return { request, correlation, connectedScopes };
}

export async function rejectSettledFilesCreationAdmission(scenario, pending) {
  const { page, bound, stateDir, wire, edgeHistory, expectedEdgeId } = scenario;
  await releaseExactFilesCreation(scenario);
  assertFilesCreationBindRefused(await readFilesCreationBindState(scenario));
  const { request, correlation, connectedScopes } = await writeSettledFilesCreationScope(scenario);
  const edges = page.locator(`svg.conn-svg ${filesCreationEdgeSelector}`);
  await expect.poll(() => edges.evaluateAll(matchesFilesCreationEdge, expectedEdgeId)).toBe(true);
  await expect(bound.locator("[data-source-trigger]")).toContainText("Folder:");
  await expect(filesCreationNotice(page)).toHaveCount(0);
  await expect
    .poll(() =>
      scopeDecisions(stateDir).some(
        (row) =>
          row.correlationId === correlation &&
          row.decision === "intent-applied" &&
          row.loss === "none" &&
          row.completeness === "complete",
      ),
    )
    .toBe(true);
  check(
    wire.requests.length === 1 && wire.requests[0] === request,
    "files-create-scope-write-count",
  );
  const settled = {
    writes: wire.requests.length,
    edges: Number(await edgeHistory.evaluate((observation) => observation.published())),
    scopes: connectedScopes.length,
  };
  await mustReject("files-create-bind-not-refused", () =>
    assertFilesCreationBindRefused({ ...pending, edges: settled.edges }),
  );
  await mustReject("files-create-bind-not-refused", () => assertFilesCreationBindRefused(settled));
  return settled;
}

async function verifyFilesCreationAdmission(lease, fixture, creation, wire, edgeHistory) {
  const { page, files, projectPath, sourcePath, readinessInferences } = fixture;
  const { stateDir } = lease.session;
  const bound = await openPendingFilesChat(page, creation);
  const { chat } = creation.captured();
  const scenario = {
    ...fixture,
    stateDir,
    bound,
    creation,
    wire,
    edgeHistory,
    expectedEdgeId: await filesCreationEdgeIdentity(files, bound),
    control: { chat, root: projectPath },
  };
  const pending = await provePendingFilesCreationAdmission(scenario);
  check(lease.provider.state.count === readinessInferences, "files-create-pending-inference");
  const settled = await rejectSettledFilesCreationAdmission(scenario, pending);
  check(creation.attempts() === 1, "files-create-duplicate-request");
  check(lease.provider.state.count === readinessInferences, "files-create-admission-inference");
  assertBodyFree(
    scopeDecisions(stateDir),
    [projectPath, sourcePath, chat.id, filesCreationTitle, filesCreationEntry, filesCreationSource],
    "files-create-evidence-content",
  );
  return {
    status: "passed",
    negativeControl: "passed",
    creationCommitted: true,
    pendingScopeWrites: pending.writes,
    pendingEdgePublished: pending.edges !== 0,
    sameChatBound: true,
    settledScopeWrites: settled.writes,
    oppositeVerdictRejected: true,
    readinessInferences,
    admissionInferences: lease.provider.state.count - readinessInferences,
  };
}

async function exerciseFilesCreationAdmission(lease, fixture, creation, wire) {
  const history = await fixture.page
    .locator("html")
    .evaluateHandle(observeFilesCreationEdges, filesCreationEdgeSelector);
  return withCaseCleanup(
    verifyFilesCreationAdmission(lease, fixture, creation, wire, history),
    () =>
      withCaseCleanup(
        history.evaluate((observation) => observation.stop()),
        () => history.dispose(),
      ),
  );
}

async function runFilesCreationAdmission(lease) {
  const fixture = await prepareFilesCreation(lease);
  const { baseURL: origin } = lease.desktop;
  const creation = await holdCommittedFilesCreation(fixture.page, fixture.projectPath, origin);
  const wire = observeFilesCreationWrites(fixture.page, origin);
  return withCaseCleanup(exerciseFilesCreationAdmission(lease, fixture, creation, wire), () => {
    wire.stop();
    return creation.dispose();
  });
}

// LAB-0437 covers Files admission around the Create Chat response. The live-configuration
// fallback is a separate open obligation.
export async function installedFilesCreationAdmission(options) {
  const lease = await openReplayDesktop(options, "creation-admission");
  return withCaseCleanup(runFilesCreationAdmission(lease), lease.stop);
}
