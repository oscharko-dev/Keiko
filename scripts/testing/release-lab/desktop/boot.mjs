import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { URL, URLSearchParams } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { chromium, expect, request } from "@playwright/test";
import { isServerInstanceId } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { isKeikoUiLaunchId } from "@oscharko-dev/keiko-contracts/runtime/ui-launch";
import { readOwnerPrivateFile } from "@oscharko-dev/keiko-security/owner-private-file";
import { clickWindowChromeButton } from "../../../../tests/e2e/support/window-chrome.ts";
import { logRows } from "../chat/draft-evidence.mjs";
import { arrangeChat, navigateSettings, readLayout, send } from "./chat.mjs";
import { assertBodyFreeHandoff, openObservedMacLauncher } from "./custody.mjs";
import { assertLocalHeadless, browserContext, privateEnv } from "./installed-desktop.mjs";
import {
  assertRestored,
  assertScopedLayout,
  check,
  mustReject,
  withCaseCleanup,
} from "./proof.mjs";

const RUNTIME = /\/_next\/static\/chunks\/(?:turbopack|webpack)-[^/]+\.js$/u;
const REPLY = "KEIKO_E2E_STREAM_OK";

async function retry(page, theme) {
  const reload = page.getByRole("button", { name: "Reload Keiko", exact: true });
  const workspace = page.locator("main.workspace");
  await Promise.all([page.waitForEvent("domcontentloaded"), reload.click()]);
  await workspace.or(reload).first().waitFor();
  assertRestored({
    workspace: await workspace.isVisible(),
    alert: await reload.isVisible(),
    theme: await page.locator("html").getAttribute("data-theme"),
    expectedTheme: theme,
  });
}

async function sendAfterRecovery(page, { frame, chatId, projectPath }) {
  await send(frame, "Check the recovered workspace");
  await frame.getByText(new RegExp(REPLY, "u")).waitFor();
  const params = new URLSearchParams({ chatId, projectPath });
  await expect
    .poll(
      async () => {
        const response = await page.request.get(`/api/chats/messages?${params.toString()}`);
        const { messages } = await response.json();
        return messages.some(
          (message) => message.role === "assistant" && message.content.includes(REPLY),
        );
      },
      { timeout: 15000 },
    )
    .toBe(true);
}

async function connected(page) {
  const response = await page.request.get("/api/workspace/state");
  check(response.status() === 200, "desktop-private-read-denied");
  return (await response.json()).workspace.storageId;
}

export async function rejectDisconnected(page) {
  const response = await page.request.get("/api/workspace/state");
  check(
    response.status() === 401 && (await response.json()).error?.code === "BROWSER_SESSION_REQUIRED",
    "desktop-private-read-permitted",
  );
  await mustReject("desktop-private-read-denied", () => connected(page));
}

// This exercises the real pairing endpoint and the already-loaded client, but not
// the system browser opener. Never invoke a person's default profile in this lab.
export async function restorePairing({ page, context, redeem }, storageId, frame) {
  await redeem();
  check((await connected(page)) === storageId, "desktop-reconnect-store");
  check(context.pages().length === 1, "desktop-second-tab");
  await expect(
    page.getByRole("complementary", { name: "Connect this browser", exact: true }),
  ).toHaveCount(0);
  await frame.getByText(new RegExp(REPLY, "u")).waitFor();
}

export async function recoverBoot(desktop, { root, theme }) {
  const { page, context } = desktop;
  const chat = await arrangeChat(page, root, "boot", theme);
  const layout = await readLayout(page, chat.key);
  let interrupted = 0;
  await page.route(RUNTIME, async (route) => {
    interrupted += 1;
    await route.abort("connectionrefused");
  });
  // Enter the same exhausted-watchdog state as boot-recovery-3187. Never re-arm on reload.
  await page.evaluate(() =>
    globalThis.sessionStorage.setItem("keiko.app-boot-recovery-reload-count", "2"),
  );
  await page.reload();
  await page.getByRole("button", { name: "Reload Keiko" }).waitFor();
  check(interrupted > 0, "desktop-missed-outage");
  const initial = interrupted;
  await mustReject("desktop-boot-not-restored", () => retry(page, theme));
  check(interrupted > initial, "desktop-missed-second-outage");
  await page.unroute(RUNTIME);
  await retry(page, theme);
  await expect(chat.frame).toHaveAttribute("data-max", "true");
  assertScopedLayout(layout, await readLayout(page, chat.key));
  await navigateSettings(page);
  await sendAfterRecovery(page, chat);
  const storageId = await connected(page);
  check(/^[0-9a-f]{64}$/u.test(storageId), "desktop-reconnect-identity");
  await context.clearCookies();
  await rejectDisconnected(page);
  await restorePairing(desktop, storageId, chat.frame);
  await desktop.restart({ deferPair: true });
  await rejectDisconnected(page);
  await restorePairing(desktop, storageId, chat.frame);
}

const OPEN_BROWSER = "/api/coding-workbench/app-session/open-browser";
const BROWSER_APPROVAL = "/api/coding-workbench/app-session/browser";
const RECONNECT_FILE = "reconnect-witness.txt";
const RESTART_NOTICE = "Keiko was restarted. Connect again; your chat and draft are kept.";

async function nativeLaunchIdentity(launcher) {
  const response = await globalThis.fetch(launcher.baseURL + "/api/health", {
    redirect: "error",
    signal: globalThis.AbortSignal.timeout(2000),
  });
  check(response.ok, "desktop-launcher-health");
  const { status, version, launchId, instanceId } = await response.json();
  const record = readOwnerPrivateFile(join(launcher.state, "ui.pid"), { maxBytes: 512 });
  const [pidText, recordedLaunch, capability] = record?.split("\n") ?? [];
  const pid = Number(pidText);
  check(
    status === "ok" &&
      version === launcher.productVersion &&
      isServerInstanceId(instanceId) &&
      isKeikoUiLaunchId(launchId) &&
      launchId === recordedLaunch &&
      Number.isSafeInteger(pid) &&
      pid > 0 &&
      capability === "browser-open-v1",
    "desktop-launcher-identity",
  );
  launcher.assertRuntimeListener(pid, launchId);
  return { pid, launchId, instanceId };
}

async function stopObservedLaunch(launcher, prior) {
  await launcher.command("stop", "browser reconnect");
  const rows = logRows(launcher.state);
  check(
    rows.some((row) => row.pid === prior.pid && row.op === "process.started") &&
      rows.some(
        (row) =>
          row.pid === prior.pid &&
          row.op === "process.exiting" &&
          ["sigterm", "shutdown-request"].includes(row.reason),
      ),
    "desktop-launcher-stop-evidence",
  );
  await launcher.command("headless");
  const next = await nativeLaunchIdentity(launcher);
  check(
    next.launchId !== prior.launchId &&
      next.instanceId !== prior.instanceId &&
      next.pid !== prior.pid,
    "desktop-launcher-reused-process",
  );
  launcher.opener.assertSettled();
  return next;
}

function nativeConnectButton(page) {
  return page.getByRole("button", { name: "Connect browser", exact: true });
}

async function assertPairingResponse(page, baseURL, state) {
  const [response] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url() === baseURL + OPEN_BROWSER && response.request().method() === "POST",
      { timeout: 10000 },
    ),
    nativeConnectButton(page).click(),
  ]);
  check(
    response.status() === 200 &&
      isDeepStrictEqual(await response.json(), { state }) &&
      isDeepStrictEqual(response.request().postDataJSON(), { origin: baseURL }),
    "desktop-opener-response",
  );
  const headers = await response.headersArray();
  check(
    headers.every(
      ({ name }) => !["set-cookie", "authorization", "location"].includes(name.toLowerCase()),
    ) && (await response.headerValue("cache-control")) === "no-store",
    "desktop-opener-response-material",
  );
  const correlation = await response.headerValue("x-keiko-correlation-id");
  check(correlation, "desktop-opener-correlation");
  return correlation;
}

async function waitForWorkspace(page, baseURL, theme) {
  await page.waitForURL((url) => url.href === baseURL + "/", { timeout: 15000 });
  await expect(page.locator("main.workspace")).toBeVisible({ timeout: 15000 });
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  await expect(
    page.getByRole("complementary", { name: "Connect this browser", exact: true }),
  ).toHaveCount(0);
  const storageId = await connected(page);
  check(/^[0-9a-f]{64}$/u.test(storageId), "desktop-reconnect-identity");
  return storageId;
}

async function assertPairingAccepted(response, state) {
  const correlation = await response.headerValue("x-keiko-correlation-id");
  check(
    response.ok() && /^[\w:.-]{8,128}$/u.test(correlation ?? "") && correlation !== "unknown",
    "desktop-opener-pairing",
  );
  await expect
    .poll(
      () =>
        logRows(state).filter(
          (row) =>
            row.correlationId === correlation &&
            row.op === "coding-app-session.paired" &&
            row.level === "info",
        ).length,
    )
    .toBe(1);
}

async function followObservedOpener(target, observed, { baseURL, state }, theme) {
  const [pairing] = await Promise.all([
    target.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        url.origin === baseURL &&
        url.pathname === "/api/coding-workbench/app-session/pair" &&
        url.search === "" &&
        response.request().method() === "POST"
      );
    }),
    target.goto(observed.url, { waitUntil: "commit" }),
  ]);
  await assertPairingAccepted(pairing, state);
  return waitForWorkspace(target, baseURL, theme);
}

async function switchToBrowserTab(context, target) {
  const focus = await context.newCDPSession(target);
  await focus.send("Emulation.setFocusEmulationEnabled", { enabled: false });
  await target.bringToFront();
}

async function openReconnectProfile({ root, baseURL, state }, theme) {
  const browser = await chromium.launch({
    channel: "chromium",
    headless: true,
    env: privateEnv(join(root, "opener-browser")),
  });
  try {
    const context = await browserContext(browser, baseURL, { theme });
    const pages = new Set();
    let outside = 0;
    await context.route("**/*", (route) => {
      const target = new URL(route.request().url());
      if (
        target.origin === baseURL ||
        pages.has(target.href) ||
        ["data:", "blob:"].includes(target.protocol)
      )
        return route.continue();
      outside += 1;
      return route.abort("blockedbyclient");
    });
    // The release lab uses the normal workspace synchronization that automation suppresses.
    await context.addInitScript(() =>
      Object.defineProperty(globalThis.navigator, "webdriver", {
        configurable: true,
        get: () => false,
      }),
    );
    const page = await context.newPage();
    // The full Chromium channel provides real tab focus while the browser is headless.
    const switchTo = (target) => switchToBrowserTab(context, target);
    const follow = async (target, observed) => {
      pages.add(observed.url);
      const storageId = await followObservedOpener(target, observed, { baseURL, state }, theme);
      if (target === page) await switchTo(target);
      return storageId;
    };
    return {
      baseURL,
      context,
      page,
      follow,
      switchTo,
      close: () => browser.close(),
      outside: () => outside,
    };
  } catch (error) {
    return withCaseCleanup(Promise.reject(error), () => browser.close());
  }
}

async function saveReconnectWindow(page, project, storageId) {
  writeFileSync(join(project, RECONNECT_FILE), "Release lab witness.\n", {
    flag: "wx",
    mode: 0o600,
  });
  await page.getByRole("button", { name: "Files", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByPlaceholder("Folder", { exact: true }).fill(project);
  await dialog.getByRole("button", { name: "Open Files", exact: true }).click();
  const frame = page.getByRole("region", { name: /^Files/u });
  await expect(frame.locator(`[role="treeitem"][data-path="${RECONNECT_FILE}"]`)).toBeVisible();
  await clickWindowChromeButton(frame, "Full screen Files window");
  await expect(frame).toHaveAttribute("data-max", "true");
  const id = await frame.getAttribute("data-window-id");
  check(id, "desktop-reconnect-window");
  let saved;
  await expect
    .poll(
      async () => {
        const response = await page.request.get("/api/workspace/state");
        if (!response.ok()) return false;
        const { workspace } = await response.json();
        saved = workspace.windows.find((window) => window.id === id);
        return (
          workspace.storageId === storageId && saved?.cfg.root === project && saved.max === true
        );
      },
      { timeout: 15000 },
    )
    .toBe(true);
  return saved;
}

async function preservedReconnectWindow(page, storageId, saved) {
  const response = await page.request.get("/api/workspace/state");
  check(response.ok(), "desktop-native-reconnect-private");
  const { workspace } = await response.json();
  check(workspace.storageId === storageId, "desktop-reconnect-store");
  assertScopedLayout(
    [saved],
    workspace.windows.filter((window) => window.id === saved.id),
  );
  const frame = page.getByRole("region", { name: /^Files/u });
  await expect(frame).toHaveAttribute("data-window-id", saved.id);
  await expect(frame).toHaveAttribute("data-max", "true");
  await expect(frame.locator(`[role="treeitem"][data-path="${RECONNECT_FILE}"]`)).toBeVisible();
}

function trackNativeFocus(page) {
  return page.evaluateHandle(() => {
    const documentStart = globalThis.performance.timeOrigin;
    let blurred = false;
    let refocused = false;
    const blur = (event) => {
      if (!event.isTrusted) return;
      blurred = true;
      refocused = false;
    };
    const focus = (event) => {
      if (event.isTrusted && blurred) refocused = true;
    };
    globalThis.addEventListener("blur", blur);
    globalThis.addEventListener("focus", focus);
    return {
      read: () => ({
        blurred,
        refocused,
        focused: globalThis.document.hasFocus(),
        sameDocument: globalThis.performance.timeOrigin === documentStart,
      }),
      stop() {
        globalThis.removeEventListener("blur", blur);
        globalThis.removeEventListener("focus", focus);
      },
    };
  });
}

function assertNativeRefocus(state) {
  check(state.sameDocument, "desktop-reconnect-original-page");
  check(state.blurred && state.refocused && state.focused, "desktop-opener-untrusted-focus");
}

function waitForBrowserApproval(page, baseURL) {
  return page
    .waitForResponse(
      (response) =>
        response.url() === baseURL + BROWSER_APPROVAL &&
        response.request().method() === "GET" &&
        response.request().frame() === page.mainFrame(),
      { timeout: 5000 },
    )
    .then(
      (response) => ({ response }),
      (cause) => ({ cause }),
    );
}

async function observeApprovalOnRefocus({ baseURL, page }, expectedState, switchAway) {
  await page.bringToFront();
  const witness = await trackNativeFocus(page);
  const readFocus = () => witness.evaluate((state) => state.read());
  await withCaseCleanup(
    (async () => {
      await expect
        .poll(async () => (await readFocus()).focused, {
          message: "The original Chromium tab did not start focused",
        })
        .toBe(true);
      await switchAway();
      await expect
        .poll(
          async () => {
            const { blurred, focused } = await readFocus();
            return blurred && !focused;
          },
          { message: "Chromium did not emit a trusted blur in the original tab" },
        )
        .toBe(true);
      const approvalResult = waitForBrowserApproval(page, baseURL);
      await page.bringToFront();
      await expect
        .poll(async () => (await readFocus()).refocused, {
          message: "Chromium did not emit a trusted focus event in the original tab",
        })
        .toBe(true);
      const observed = await readFocus();
      assertNativeRefocus(observed);
      await mustReject("desktop-opener-untrusted-focus", () =>
        assertNativeRefocus({ ...observed, refocused: false }),
      );
      const { response: approval, cause } = await approvalResult;
      check(approval, "desktop-opener-approval-read", { cause });
      check(
        approval.status() === 200 && (await approval.json()).state === expectedState,
        "desktop-opener-approval-state",
      );
    })(),
    () =>
      withCaseCleanup(
        witness.evaluate((state) => state.stop()),
        () => witness.dispose(),
      ),
  );
}

async function reopenInProfile(profile, witness, storageId, saved) {
  const { context, page, follow } = profile;
  await rejectDisconnected(page);
  await mustReject("desktop-native-reconnect-private", () =>
    preservedReconnectWindow(page, storageId, saved),
  );
  let opened;
  await withCaseCleanup(
    (async () => {
      await observeApprovalOnRefocus(profile, "active", async () => {
        opened = await context.newPage();
        check(context.pages().length === 2, "desktop-opener-tab-count");
        await profile.switchTo(opened);
        check((await follow(opened, witness)) === storageId, "desktop-reconnect-store");
        await preservedReconnectWindow(opened, storageId, saved);
      });
      await expect(
        page.getByRole("complementary", { name: "Connect this browser", exact: true }),
      ).toHaveCount(0, { timeout: 15000 });
      await preservedReconnectWindow(page, storageId, saved);
    })(),
    () => opened?.close(),
  );
  check(context.pages().length === 1, "desktop-opener-tab-count");
}

export async function reconnectFromUi(launcher, profile, launch, storageId, saved, state) {
  const { page } = profile;
  const causal = await assertPairingResponse(page, launcher.baseURL, state);
  const witness = await launcher.opener.next("execFile", state === "failed");
  check(witness.pid === launch.pid, "desktop-opener-wrong-process");
  await expect
    .poll(
      () =>
        logRows(launcher.state).filter(
          (row) =>
            row.correlationId === causal &&
            row.pid === launch.pid &&
            row.op === "coding-app-session.browser-open" &&
            row.outcome === state &&
            row.level === (state === "opened" ? "info" : "warn") &&
            row.completeness === "complete" &&
            row.loss === "none",
        ).length,
    )
    .toBe(1);
  if (state === "opened") await reopenInProfile(profile, witness, storageId, saved);
  else {
    await expect(
      page
        .getByRole("complementary", { name: "Connect this browser", exact: true })
        .getByRole("button", { name: "Retry", exact: true }),
    ).toBeVisible();
    await rejectDisconnected(page);
    await mustReject("desktop-native-reconnect-private", () =>
      preservedReconnectWindow(page, storageId, saved),
    );
  }
}

async function observeClosedSession(profile) {
  const { page, context } = profile;
  await rejectDisconnected(page);
  let blank;
  await withCaseCleanup(
    observeApprovalOnRefocus(profile, "unavailable", async () => {
      blank = await context.newPage();
      await profile.switchTo(blank);
    }),
    () => blank?.close(),
  );
  await expect(nativeConnectButton(page)).toBeVisible();
}

async function verifyStartAndReopen(launcher, profile, isolated) {
  const { page, context } = profile;
  await launcher.command("start");
  const first = await nativeLaunchIdentity(launcher);
  const launch = await launcher.opener.next("spawn");
  check(launch.pid !== first.pid, "desktop-opener-wrong-process");
  const storageId = await profile.follow(page, launch);
  const saved = await saveReconnectWindow(page, launcher.project, storageId);
  await rejectDisconnected({ request: isolated });
  await context.clearCookies({ name: "keiko_coding_app_session" });
  await observeClosedSession(profile);
  await launcher.command("start", "reopen without the browser session");
  check(
    isDeepStrictEqual(await nativeLaunchIdentity(launcher), first),
    "desktop-launcher-replaced-process",
  );
  const reopened = await launcher.opener.next("spawn");
  check(reopened.pid === first.pid, "desktop-opener-wrong-process");
  await reopenInProfile(profile, reopened, storageId, saved);
  return { first, storageId, saved };
}

function observeRestartNotice(page) {
  return page.evaluateHandle((notice) => {
    let seen = false;
    const scan = (records) => {
      seen ||= records.some(
        (record) =>
          record.target.textContent?.includes(notice) ||
          Array.from(record.addedNodes).some((node) => node.textContent?.includes(notice)),
      );
    };
    const observer = new globalThis.MutationObserver(scan);
    observer.observe(globalThis.document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    return () => {
      scan(observer.takeRecords());
      observer.disconnect();
      return seen;
    };
  }, RESTART_NOTICE);
}

async function observeSameInstanceReconnect(launcher, profile, first, storageId, saved) {
  const { page, context } = profile;
  await expect
    .poll(() =>
      page.evaluate(() => globalThis.sessionStorage.getItem("keiko.connected-server-instance")),
    )
    .toBe(first.instanceId);
  const notice = await observeRestartNotice(page);
  try {
    const [health] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.url() === launcher.baseURL + "/api/health" &&
          response.request().method() === "GET",
      ),
      context
        .clearCookies({ name: "keiko_coding_app_session" })
        .then(() => observeClosedSession(profile)),
    ]);
    check(
      health.ok() && (await health.json()).instanceId === first.instanceId,
      "desktop-same-instance-check",
    );
    await reconnectFromUi(launcher, profile, first, storageId, saved, "opened");
    check(!(await notice.evaluate((stop) => stop())), "desktop-mislabeled-browser-reconnect");
  } finally {
    await notice.evaluate((stop) => stop());
    await notice.dispose();
  }
}

export async function verifyObservedReconnect(launcher, profile, isolated) {
  const { page } = profile;
  const { first, storageId, saved } = await verifyStartAndReopen(launcher, profile, isolated);
  await observeSameInstanceReconnect(launcher, profile, first, storageId, saved);
  const second = await stopObservedLaunch(launcher, first);
  await observeClosedSession(profile);
  await expect(page.getByText(RESTART_NOTICE, { exact: true })).toBeVisible();
  await reconnectFromUi(launcher, profile, second, storageId, saved, "opened");
  await rejectDisconnected({ request: isolated });
  const control = await stopObservedLaunch(launcher, second);
  await observeClosedSession(profile);
  launcher.opener.refuse();
  await reconnectFromUi(launcher, profile, control, storageId, saved, "failed");
  launcher.opener.assertSettled();
}

function verifyOpenerDelivery(stateDir) {
  const rows = logRows(stateDir);
  assertBodyFreeHandoff(JSON.stringify(rows));
  const delivery = rows.filter((row) => row.op === "security.browser-handoff.delivery");
  check(
    delivery.length === 5 &&
      delivery.every(
        (row) =>
          row.delivery === "handoff-page" && row.completeness === "complete" && row.loss === "none",
      ),
    "desktop-opener-delivery",
  );
}

export async function nativeBrowserReconnect({ root, artifact, theme }) {
  assertLocalHeadless("desktop-opener-browser-isolation");
  check(theme === "light" || theme === "dark", "desktop-theme");
  const launcher = await openObservedMacLauncher({ root, artifact });
  const clients = {};
  return withCaseCleanup(exerciseNativeReconnect(launcher, theme, clients), () =>
    withCaseCleanup(closeReconnectClients(clients), launcher.close),
  );
}

async function exerciseNativeReconnect(launcher, theme, clients) {
  clients.profile = await openReconnectProfile(launcher, theme);
  clients.isolated = await request.newContext({ baseURL: launcher.baseURL });
  await verifyObservedReconnect(launcher, clients.profile, clients.isolated);
  verifyOpenerDelivery(launcher.state);
  check(clients.profile.outside() === 0, "desktop-opener-browser-egress");
  return {
    status: "passed",
    negativeControl: "passed",
    platform: "darwin",
    theme,
    opener: "observed-macos-opener",
    launches: 3,
    uiReconnects: 2,
    control: "opener-refused",
  };
}

async function closeReconnectClients({ isolated, profile }) {
  const closed = await Promise.allSettled([isolated?.dispose(), profile?.close()]);
  const errors = closed.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
  check(errors.length === 0, "desktop-opener-browser-cleanup", {
    cause: new AggregateError(errors, "Reconnect client cleanup failed"),
  });
}
