import { readFileSync } from "node:fs";
import { join } from "node:path";
import { URLSearchParams } from "node:url";
import { expect } from "@playwright/test";
import { activateChatModel } from "../../../../tests/e2e/support/chat-model-activation.ts";
import { arrangeChat, readLayout, send } from "./chat.mjs";
import { assertScopedLayout, check, mustReject } from "./proof.mjs";

const STATE = "/api/workspace/state";
const LEGACY = {
  "keiko.workspace.v4": JSON.stringify([
    { id: "former", type: "chat", x: 60, y: 40, w: 740, h: 500, z: 1, cfg: { chatId: "legacy" } },
  ]),
  "keiko.view": JSON.stringify({ x: 999, y: 999, zoom: 0.3 }),
  "keiko.conns.v1": JSON.stringify([]),
};

async function snapshot(page) {
  const response = await page.request.get(STATE);
  check(response.ok(), "desktop-workspace-read");
  const { workspace } = await response.json();
  check(/^[0-9a-f]{64}$/u.test(workspace.storageId), "desktop-store-id");
  return workspace;
}

async function observeLayout(page, store) {
  const { key, expected, storageId, label } = store;
  await page
    .locator(`[data-window-id="chat-${label}"]`)
    .getByRole("textbox", { name: "Chat message" })
    .waitFor();
  await expect
    .poll(async () => {
      const current = await snapshot(page);
      return current.storageId === storageId && current.windows.length === 2;
    })
    .toBe(true);
  assertScopedLayout(expected, (await snapshot(page)).windows);
  assertScopedLayout(expected, await readLayout(page, key));
  const rendered = await page.locator(".window[data-window-id]").evaluateAll((frames) =>
    frames.map((frame) => ({
      id: frame.dataset.windowId,
      max: frame.dataset.max,
      width: frame.style.width,
      height: frame.style.height,
      transform: frame.style.transform,
    })),
  );
  check(rendered.length === 2, "desktop-foreign-window");
  return rendered;
}

async function saveStore(page, options, label) {
  const { storageId } = await snapshot(page);
  await activateChatModel(page.request);
  const { frame, key, chatId, projectPath } = await arrangeChat(
    page,
    options.root,
    label,
    options.theme,
    true,
  );
  const prompt = "Preserve the contents of workspace " + label;
  await send(frame, prompt);
  await frame.getByText(/KEIKO_E2E_STREAM_OK/u).waitFor();
  await frame.getByRole("button", { name: "Restore Chat window", exact: true }).click();
  await expect
    .poll(async () => (await readLayout(page, key)).find((item) => item.cfg.chatId === chatId)?.max)
    .toBe(false);
  await expect
    .poll(
      async () => (await snapshot(page)).windows.find((item) => item.cfg.chatId === chatId)?.max,
    )
    .toBe(false);
  const expected = await readLayout(page, key);
  check(
    expected.some((item) => item.cfg.root === projectPath),
    "desktop-unbound-files",
  );
  const store = { storageId, key, expected, label, chatId, prompt, projectPath };
  return { ...store, rendered: await observeLayout(page, store) };
}

// Delay the application's next real save *before* native fetch reads the current
// session cookie. Its body and identity headers remain those of the live A tab.
async function holdSave(page) {
  await page.evaluate(() => {
    const original = globalThis.fetch;
    const gate = new Promise((release) =>
      globalThis.addEventListener("lab-release", release, { once: true }),
    );
    globalThis.fetch = async (input, init) => {
      if (input === "/api/workspace/state") {
        if (init?.method === "PUT")
          globalThis.document.documentElement.dataset.pendingSave = "true";
        await gate;
      }
      return original.call(globalThis, input, init);
    };
  });
  await page.getByRole("button", { name: "Full screen Chat window", exact: true }).click();
  await page.locator('html[data-pending-save="true"]').waitFor({ state: "attached" });
}

async function releaseSave(page, storageId) {
  const [response] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().endsWith(STATE) &&
        response.request().method() === "PUT" &&
        response.request().headers()["x-keiko-workspace-storage"] === storageId,
    ),
    page.evaluate(() => globalThis.dispatchEvent(new globalThis.Event("lab-release"))),
  ]);
  check(
    response.status() === 409 &&
      (await response.json()).error?.code === "WORKSPACE_STORAGE_CHANGED",
    "desktop-accepted-stale-save",
  );
}

async function reopen(desktop, options, label) {
  await desktop.page.goto("about:blank");
  await desktop.restart({ stateDir: join(options.root, label) });
}

/** @public Named assertion bound by the release-lab contract inventory. */
export async function restoreAfterSwitch(desktop, options) {
  const { page } = desktop;
  // Same switch used by workspace-performance.spec.ts. The product intentionally
  // disables workspace polling and PUT under WebDriver, so require actual PUT traffic.
  await page.addInitScript(() =>
    Object.defineProperty(globalThis.navigator, "webdriver", {
      configurable: true,
      get: () => false,
    }),
  );
  const seed = await page.addInitScript((snapshots) => {
    if (globalThis.location.protocol === "http:")
      for (const [key, value] of Object.entries(snapshots))
        globalThis.localStorage.setItem(key, value);
  }, LEGACY);
  const first = await saveStore(page, options, "A");
  await seed.dispose();
  await reopen(desktop, options, "B");
  const second = await saveStore(page, options, "B");
  check(first.storageId !== second.storageId, "desktop-reused-store");
  await reopen(desktop, options, "A");
  await page.goto("/");
  expect(await observeLayout(page, first)).toEqual(first.rendered);
  await holdSave(page);
  await expect
    .poll(async () => (await readLayout(page, first.key)).some((item) => item.max))
    .toBe(true);
  const savedA = { ...first, expected: await readLayout(page, first.key) };
  await desktop.restart({ stateDir: join(options.root, "B") });
  check((await snapshot(page)).storageId === second.storageId, "desktop-wrong-store");
  await releaseSave(page, first.storageId);
  expect(await observeLayout(page, second)).toEqual(second.rendered);
  await reopen(desktop, options, "A");
  await page.goto("/");
  await observeLayout(page, savedA);
  await expect(page.locator('[data-window-id="chat-A"]')).toHaveAttribute("data-max", "true");
  assertScopedLayout(second.expected, await readLayout(page, second.key));
  return { first, second };
}

/** @public Named assertion bound by the release-lab contract inventory. */
export async function rejectBlankLayout(desktop, options, second) {
  const { page } = desktop;
  // After verifying both originals, deliberately lose an original in this disposable profile.
  await page.evaluate((key) => globalThis.localStorage.removeItem(key), second.key);
  await reopen(desktop, options, "B");
  await page.goto("/");
  await page.getByRole("button", { name: "Start a new chat", exact: true }).waitFor();
  await mustReject("desktop-layout-changed", async () =>
    assertScopedLayout(second.expected, await readLayout(page, second.key)),
  );
}

/** @public Named assertion bound by the release-lab contract inventory. */
export async function verifyLayoutRecovery(page, { chatId, projectPath, prompt }) {
  const intact = await page.evaluate(
    (entries) =>
      Object.entries(entries).every(
        ([key, value]) => globalThis.localStorage.getItem(key) === value,
      ),
    LEGACY,
  );
  check(intact, "desktop-legacy-changed");
  check(!(await page.locator('[data-window-id="former"]').count()), "desktop-legacy-replayed");
  const params = new URLSearchParams({ chatId, projectPath });
  const response = await page.request.get("/api/chats/messages?" + params.toString());
  check(response.ok(), "desktop-history-unavailable");
  const { messages } = await response.json();
  check(
    messages.length === 2 &&
      messages[0].role === "user" &&
      messages[0].content === prompt &&
      messages[1].role === "assistant" &&
      messages[1].content.includes("KEIKO_E2E_STREAM_OK"),
    "desktop-layout-erased-chat",
  );
  check(
    readFileSync(join(projectPath, "README.md"), "utf8") === "# Desktop release lab\n",
    "desktop-layout-erased-file",
  );
}

/** @public Named assertion bound by the release-lab contract inventory. */
export async function rejectLostLegacy(page, store) {
  await page.evaluate(() => globalThis.localStorage.removeItem("keiko.workspace.v4"));
  await mustReject("desktop-legacy-changed", () => verifyLayoutRecovery(page, store));
}

export async function switchStores(desktop, options) {
  const { first, second } = await restoreAfterSwitch(desktop, options);
  await verifyLayoutRecovery(desktop.page, first);
  await rejectBlankLayout(desktop, options, second);
  await verifyLayoutRecovery(desktop.page, second);
  await rejectLostLegacy(desktop.page, second);
}
