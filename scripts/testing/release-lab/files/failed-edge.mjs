import { join } from "node:path";
import { URL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { expect } from "@playwright/test";
import { connectedScopeFingerprint } from "../../../../packages/keiko-ui/src/app/components/desktop/hooks/workspaceScopeIdentity.ts";
import { logRows } from "../chat/draft-evidence.mjs";
import { waitForChatTurn } from "../chat/turn-answer.mjs";
import { startInstalledDesktop } from "../desktop/installed-desktop.mjs";
import {
  sourcesNotice,
  sourcesNotUpdated as failed,
  sourcesUpdating as pending,
} from "../desktop/notice-text.mjs";
import { check, mustReject, withCaseCleanup } from "../desktop/proof.mjs";
import {
  assertBodyFree,
  assertScope,
  isChatTurnPath,
  refusedAttempt,
  trackFilesReadRoutes,
} from "./evidence.mjs";
import {
  connectFiles,
  mountBeforeChatSave,
  releaseMountedChatSave,
  sameChatSources,
} from "./fixture.mjs";

const draft = "What value does retained.ts export?";
const correlationHeader = "x-keiko-correlation-id";

function forChat(url, chat) {
  return url.pathname === "/api/chats" && url.searchParams.get("id") === chat.id;
}

function lifecycle(stateDir) {
  return logRows(stateDir).filter((row) => row.op === "client.files-scope.decision");
}

async function decision(stateDir, kind, belongsTo) {
  let observed;
  await expect
    .poll(() => {
      const rows = lifecycle(stateDir);
      observed = rows.find((row) => row.decision === kind && belongsTo(row, rows));
      return observed?.completeness === "complete" && observed.loss === "none";
    })
    .toBe(true);
  return observed;
}

async function canonical(page, { chat }) {
  const response = await page.request.get("/api/chats", {
    params: { projectPath: chat.projectPath, id: chat.id },
  });
  check(response.ok(), "files-recovery-read");
  const loaded = (await response.json()).chats.find(({ id }) => id === chat.id);
  check(loaded, "files-recovery-chat");
  return loaded.connectedScopes;
}

function unchanged(scopes, baseline) {
  check(isDeepStrictEqual(scopes, baseline), "files-forget-removed-canonical-source");
}

function buttons(page) {
  return {
    legacy: page.getByRole("button", {
      name: "Remove connection: no folder selected",
      exact: true,
    }),
    confirm: page.getByRole("button", {
      name: /^Confirm removal of connection: no folder selected\./u,
    }),
    forget: page.getByRole("button", {
      name: "Remove connection only; keep chat sources",
      exact: true,
    }),
    active: page.getByRole("button", { name: "Remove connection: uses active/", exact: true }),
    confirmActive: page.getByRole("button", {
      name: /^Confirm removal of connection: uses active\/\./u,
    }),
    badges: page.locator(".conn-badge"),
  };
}

async function deniedSend({ bound, composer, send }, status) {
  await expect(bound.getByRole("status").filter({ hasText: status })).toBeVisible();
  await expect(send).toHaveAttribute("aria-disabled", "true");
  await expect(send).toHaveAttribute("type", "button");
  await composer.press("Enter");
  await expect(composer).toHaveText(draft);
}

async function pauseTeardown(page, { chat }) {
  let lookup;
  const origin = new URL(page.url()).origin;
  const gate = Promise.withResolvers();
  const owner = await trackFilesReadRoutes(
    page,
    (url) =>
      url.origin === origin &&
      forChat(url, chat) &&
      url.searchParams.get("projectPath") === chat.projectPath,
    async (route, settle, wait) => {
      const request = route.request();
      if (lookup || request.method() !== "GET") return settle((held) => held.fallback());
      check(request.headers()[correlationHeader], "files-recovery-unjoined-teardown");
      lookup = request;
      if (await wait(gate.promise)) await settle((held) => held.continue());
    },
  );
  return { ...owner, lookup: () => lookup, release: gate.resolve };
}

async function assertForgotten({ legacy, badges }, control) {
  check((await legacy.count()) === 0, "files-pending-edge-still-present");
  check((await badges.count()) === 1, "files-forget-removed-unrelated-edge");
  await expect(control.legacyFiles).toBeVisible();
  await expect(control.files).toBeVisible();
}

export async function refusesPendingForget({ page, stateDir, control }) {
  const edge = buttons(page);
  await expect(edge.badges).toHaveCount(2);
  await expect(edge.forget).toBeVisible();
  await expect(sourcesNotice(control.bound, failed)).toBeVisible();
  await control.composer.fill(draft);
  const teardown = await pauseTeardown(page, control);
  return withCaseCleanup(
    verifyPendingForget({ page, stateDir, control }, edge, teardown),
    teardown.dispose,
  );
}

async function verifyPendingForget({ page, stateDir, control }, edge, teardown) {
  await edge.legacy.click();
  await edge.confirm.click();
  await expect.poll(() => Boolean(teardown.lookup()) || teardown.failed()).toBe(true);
  teardown.assertHealthy();
  const lookup = teardown.lookup();
  check(lookup.failure() === null, "files-forget-lookup-not-held");
  const failedId = lookup.headers()[correlationHeader];
  const belongsToEdge = (row) => row.correlationId === failedId;
  await edge.forget.click();
  await deniedSend(control, pending);
  await decision(stateDir, "intent-send-refused", belongsToEdge);
  await mustReject("files-pending-edge-still-present", () => assertForgotten(edge, control));
  unchanged(await canonical(page, control), control.baseline);
  check(
    !lifecycle(stateDir).some((row) => belongsToEdge(row) && row.decision === "released"),
    "files-forgot-pending",
  );
  teardown.release();
  await decision(stateDir, "blocked-ambiguous", belongsToEdge);
  await decision(stateDir, "intent-failed", belongsToEdge);
  await expect(sourcesNotice(control.bound, failed)).toBeVisible();
  return failedId;
}

function hasPendingDirectory(request, { root }) {
  return (
    request.method() === "PATCH" &&
    request
      .postDataJSON()
      ?.connectedScopes?.some(
        (scope) =>
          scope.root === root &&
          scope.kind === "directory" &&
          isDeepStrictEqual(scope.relativePaths, ["docs"]),
      )
  );
}

function removesActiveSource(request, { baseline, root }) {
  return (
    request.method() === "PATCH" &&
    isDeepStrictEqual(
      request.postDataJSON()?.connectedScopes,
      baseline.filter((scope) => scope.root !== root),
    )
  );
}

async function pauseScopeWrite(page, control, matches) {
  const attempts = new Map();
  const lookups = new Set();
  const origin = new URL(page.url()).origin;
  const gate = Promise.withResolvers();
  const match = (url) => url.origin === origin && forChat(url, control.chat);
  const listen = (request) => {
    if (request.method() !== "GET" || !match(new URL(request.url()))) return;
    const id = request.headers()[correlationHeader];
    if (id) lookups.add(id);
  };
  const owner = await trackFilesReadRoutes(page, match, async (route, settle, wait) => {
    const request = route.request();
    if (!matches(request, control)) return settle((held) => held.fallback());
    const id = request.headers()[correlationHeader];
    check(id, "files-recovery-unjoined-write");
    attempts.set(id, request);
    if (await wait(gate.promise)) await settle((held) => held.continue());
  });
  page.on("request", listen);
  return {
    attempts,
    lookups,
    failed: owner.failed,
    assertHealthy: owner.assertHealthy,
    release: gate.resolve,
    async dispose() {
      page.off("request", listen);
      await owner.dispose();
    },
  };
}

function isSend(request, { chat }) {
  return (
    request.method() === "POST" &&
    isChatTurnPath(new URL(request.url()).pathname) &&
    request.postDataJSON()?.chatId === chat.id
  );
}

async function verifyDirectoryApplied({ page, stateDir, control }, held) {
  await expect(sourcesNotice(control.bound, pending)).toHaveCount(0);
  await expect(control.send).toBeEnabled();
  const scopes = await canonical(page, control);
  const [active, retained] = control.roots;
  check(scopes.length === 2, "files-forget-removed-unrelated-scope");
  const activeScopes = scopes.filter(({ root }) => root === active);
  assertScope(activeScopes, active, "directory", ["docs"]);
  unchanged(
    scopes.filter(({ root }) => root === retained),
    control.baseline.filter(({ root }) => root === retained),
  );
  const fingerprint = connectedScopeFingerprint(activeScopes[0]);
  check(fingerprint, "files-recovery-fingerprint");
  await decision(
    stateDir,
    "intent-applied",
    (row, rows) =>
      held.lookups.has(row.correlationId) &&
      rows.some(
        (ack) =>
          ack.correlationId === row.correlationId &&
          ack.decision === "acknowledged" &&
          ack.bindingFingerprint === fingerprint,
      ),
  );
}

async function verifyRemovalApplied({ page, stateDir, control }, held) {
  await expect(sourcesNotice(control.bound, pending)).toHaveCount(0);
  await expect(control.send).toBeEnabled();
  await expect(buttons(page).badges).toHaveCount(0);
  unchanged(
    await canonical(page, control),
    control.baseline.filter(({ root }) => root !== control.root),
  );
  await decision(stateDir, "intent-applied", (row) => held.attempts.has(row.correlationId));
}

async function completeHeldForget(scenario, failedId, start, verifyApplied, held) {
  const { page, stateDir, control } = scenario;
  const edge = buttons(page);
  await start(edge);
  await expect.poll(() => held.attempts.size > 0 || held.failed()).toBe(true);
  held.assertHealthy();
  unchanged(await canonical(page, control), control.baseline);
  const refusals = new Set(
    lifecycle(stateDir)
      .filter((row) => row.decision === "intent-send-refused")
      .map((row) => row.correlationId),
  );
  check(
    [...held.attempts.values()].some((request) => request.failure() === null),
    "files-forget-write-not-held",
  );
  await edge.forget.click();
  check((await edge.forget.count()) === 0, "files-forget-queued-behind-unrelated");
  await assertForgotten(edge, control);
  await deniedSend(control, pending);
  const refused = await decision(
    stateDir,
    "intent-send-refused",
    (row) => !refusals.has(row.correlationId),
  );
  await decision(stateDir, "released", (row) => row.correlationId === failedId);
  unchanged(await canonical(page, control), control.baseline);
  held.release();
  await verifyApplied(scenario, held);
  check(
    held.attempts.has(refused.correlationId) || held.lookups.has(refused.correlationId),
    "files-unjoined-pending-refusal",
  );
}

async function forgetWithHeldRequest(scenario, failedId, start, matches, verifyApplied) {
  const held = await pauseScopeWrite(scenario.page, scenario.control, matches);
  await withCaseCleanup(
    completeHeldForget(scenario, failedId, start, verifyApplied, held),
    held.dispose,
  );
}

export async function forgetFailedEdgeWhilePending(scenario, failedId) {
  await forgetWithHeldRequest(
    scenario,
    failedId,
    async ({ active, confirmActive }) => {
      await active.click();
      await confirmActive.click();
    },
    removesActiveSource,
    verifyRemovalApplied,
  );
}

export async function forgetDuringNavigation(scenario, failedId) {
  await forgetWithHeldRequest(
    scenario,
    failedId,
    () => scenario.control.files.locator('.tr-dir-enter[data-path="docs"]').click(),
    hasPendingDirectory,
    verifyDirectoryApplied,
  );
}

async function exercise({ page, stateDir, control }, mode) {
  let sends = 0;
  const recordSend = (request) => {
    if (isSend(request, control)) sends++;
  };
  page.on("request", recordSend);
  try {
    const scenario = { page, stateDir, control };
    const failedId = await refusesPendingForget(scenario);
    if (mode === "navigation") await forgetDuringNavigation(scenario, failedId);
    else await forgetFailedEdgeWhilePending(scenario, failedId);
    check(sends === 0, "files-forget-admitted-pending-send");
    const [accepted] = await Promise.all([
      waitForChatTurn(page, (request) => isSend(request, control), { timeout: 5000 }),
      control.send.click(),
    ]);
    check(
      new URL(accepted.url()).pathname === "/api/chats/messages/grounded",
      "files-recovery-grounding",
    );
    check(
      accepted.ok() && accepted.request().postDataJSON().content === draft,
      "files-recovery-send",
    );
    await expect(control.composer).toHaveText("");
    await expect(control.bound.locator('[data-role="assistant"] .chat-msg-content')).toHaveCount(1);
    check(sends === 1, "files-recovery-send-count");
    assertBodyFree(
      lifecycle(stateDir),
      [draft, "retained.ts", "export const retained", ...control.roots],
      "files-forget-content",
    );
  } finally {
    page.off("request", recordSend);
  }
}

async function exerciseInstalledRecovery(page, { root, stateDir, theme }, mode) {
  const control = await sameChatSources({ page, root, theme });
  await exercise({ page, stateDir, control }, mode);
  return { status: "passed", negativeControl: "passed" };
}

async function installedRecovery({ root, artifact, theme }, mode) {
  const stateDir = join(root, "state");
  const desktop = await startInstalledDesktop({ stateDir, artifact, theme });
  return withCaseCleanup(
    exerciseInstalledRecovery(desktop.page, { root, stateDir, theme }, mode),
    desktop.stop,
  );
}

export async function failedEdgeRecovery(options) {
  return installedRecovery(options, "disconnect");
}

export async function failedEdgeRecoveryDuringNavigation(options) {
  return installedRecovery(options, "navigation");
}

async function savedMountedChat(page, control) {
  const response = await page.request.get("/api/workspace/state");
  check(response.ok(), "files-mounted-saved-layout");
  const { workspace } = await response.json();
  const saved = workspace.windows.find(({ id }) => id === "bound" + control.suffix);
  check(saved, "files-mounted-window-missing");
  return saved;
}

export function assertChatNotSaved(window) {
  check(window.cfg.chatId === undefined, "files-mounted-chat-already-saved");
}

function observeMountedLookups(page, control) {
  const ids = new Set();
  const record = (request) => {
    const url = new URL(request.url());
    if (request.method() !== "GET" || !forChat(url, control.chat)) return;
    const id = request.headers()[correlationHeader];
    if (id) ids.add(id);
  };
  page.on("request", record);
  return { ids, stop: () => page.off("request", record) };
}

// The desktop writes its layout to browser storage a moment after the server acknowledged the scope,
// so the replacement waits until the connection it replaces is stored.
async function restoreMountedLegacyEdge(peer, storageKeys, suffix) {
  await peer.goto("/api/health");
  try {
    await expect.poll(() => replaceStoredEdge(peer, storageKeys, suffix)).toBe(true);
  } catch (cause) {
    check(false, "files-mounted-legacy-layout", { cause });
  }
}

function replaceStoredEdge(peer, storageKeys, suffix) {
  return peer.evaluate(
    ({ keys, suffix }) => {
      const windows = JSON.parse(globalThis.localStorage.getItem(keys.workspace) ?? "[]");
      const connections = JSON.parse(globalThis.localStorage.getItem(keys.connections) ?? "[]");
      const source = windows.find(({ id }) => id === "sources" + suffix);
      const chatId = "bound" + suffix;
      const previous = connections.find(({ a, b }) => [a, b].includes(source?.id));
      if (
        source === undefined ||
        previous === undefined ||
        ![previous.a, previous.b].includes(chatId)
      )
        return false;
      const legacy = {
        ...source,
        id: "mounted-legacy-files",
        cfg: { ...source.cfg, activeDirectoryPath: "docs", activeFilePath: undefined },
      };
      globalThis.localStorage.setItem(
        keys.workspace,
        JSON.stringify(windows.map((window) => (window.id === source.id ? legacy : window))),
      );
      globalThis.localStorage.setItem(
        keys.connections,
        JSON.stringify([
          {
            id: "mounted-legacy-edge",
            a: legacy.id,
            b: chatId,
            boundChatWindowId: chatId,
            boundScopeElided: true,
          },
        ]),
      );
      return true;
    },
    { keys: storageKeys, suffix },
  );
}

async function inspectMountedLegacyEdge({ page, stateDir, control, storageKeys, lookups, peer }) {
  await connectFiles(control.files, control.bound);
  await expect(control.bound.locator("[data-source-trigger]")).toContainText("Folder:");
  await decision(stateDir, "acknowledged", (row) => lookups.ids.has(row.correlationId));
  const current = await canonical(page, control);
  assertScope(current, control.root, "workspace-root", []);
  assertChatNotSaved(await savedMountedChat(page, control));
  lookups.ids.clear();
  // Replay the legacy opaque edge through a native storage event in the same browser profile.
  // The Chat window is preserved and the fresh Files window restores its real selected folder.
  await restoreMountedLegacyEdge(peer, storageKeys, control.suffix);
  const legacy = page.locator('[data-window-id="mounted-legacy-files"]');
  await expect(legacy.locator('.tr-file[data-path="docs/mounted-persistence.ts"]')).toBeVisible();
  const belongsTo = (row) => lookups.ids.has(row.correlationId);
  await decision(stateDir, "blocked-ambiguous", belongsTo);
  // Forget acts on the failed attempt, so an automatic repeat has to settle first.
  await expect.poll(() => refusedAttempt(lifecycle(stateDir).filter(belongsTo))).toBeDefined();
  await expect(sourcesNotice(control.bound, failed)).toBeVisible();
  const forget = buttons(page).forget;
  await forget.click();
  await decision(
    stateDir,
    "released",
    (row, rows) => row.correlationId === refusedAttempt(rows.filter(belongsTo)),
  );
  await expect(forget).toHaveCount(0);
  await expect(legacy).toBeVisible();
  await control.composer.fill(draft);
  await expect(control.send).toBeEnabled();
  unchanged(await canonical(page, control), current);
  assertChatNotSaved(await savedMountedChat(page, control));
}

export async function recoverMountedLegacyEdge(page, stateDir, control, storageKeys) {
  const lookups = observeMountedLookups(page, control);
  const peer = await page.context().newPage();
  await withCaseCleanup(
    inspectMountedLegacyEdge({ page, stateDir, control, storageKeys, lookups, peer }),
    async () => {
      lookups.stop();
      await peer.close();
    },
  );
}

async function inspectMountedIdentityBeforeSave({ page, root, stateDir, theme }) {
  const { control, storageKeys } = await mountBeforeChatSave({ page, root, theme });
  assertChatNotSaved(await savedMountedChat(page, control));
  await recoverMountedLegacyEdge(page, stateDir, control, storageKeys);
  await releaseMountedChatSave(page);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect
    .poll(async () => (await savedMountedChat(page, control)).cfg.chatId)
    .toBe(control.chat.id);
  await mustReject("files-mounted-chat-already-saved", async () =>
    assertChatNotSaved(await savedMountedChat(page, control)),
  );
  assertBodyFree(lifecycle(stateDir), [control.root, draft], "files-mounted-content");
  return {
    status: "passed",
    negativeControl: "passed",
    identityBoundary: "server-workspace-save",
  };
}

export async function mountedIdentityBeforeSave({ root, artifact, theme }) {
  const stateDir = join(root, "state");
  const desktop = await startInstalledDesktop({ stateDir, artifact, theme });
  const { page } = desktop;
  return withCaseCleanup(inspectMountedIdentityBeforeSave({ page, root, stateDir, theme }), () =>
    withCaseCleanup(releaseMountedChatSave(page), () => desktop.stop()),
  );
}
