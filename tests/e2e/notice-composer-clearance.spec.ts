// No app-level notice may lie over work (design-system/messages.html#placement). These journeys raise
// the update and window-limit notices and measure the rendered page: whatever lies on a composer or its Send button, or
// clips them on a low screen, turns them red.
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installLiveCodingWorkbenchRuntime } from "./support/coding-workbench-live-runtime.js";
import { workspaceStorageArgs } from "./support/workspace-storage.js";

const CHAT_WINDOW_ID = "e2e-notice-chat-window";
const MUTATION_HEADERS = { "X-Keiko-CSRF": "1" };
const VIEWPORTS = [
  { width: 1024, height: 700 },
  { width: 1280, height: 800 },
  { width: 1920, height: 1080 },
  { width: 640, height: 700 },
  // A small laptop with Windows display scaling: little height.
  { width: 1280, height: 480 },
  { width: 910, height: 460 },
  { width: 640, height: 520 },
] as const;
const tempRoots: string[] = [];

test.afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// The hermetic server never reports a newer release, so its own preflight answer is kept and only
// its availability is raised: the notice renders as a person on an older release sees it.
async function answerWithNewerRelease(page: Page, when?: Promise<void>): Promise<void> {
  await page.route("**/api/update/preflight", async (route) => {
    const response = await route.fetch();
    const report = (await response.json()) as Record<string, unknown>;
    await when;
    await route.fulfill({
      response,
      json: {
        ...report,
        updateAvailable: true,
        status: "update-available",
        availabilityState: "update-available",
        registryStatus: "ok",
        targetVersion: "999.0.0",
        userActionRequired: true,
        manualUpdateRequired: false,
        blockers: [],
      },
    });
  });
}

async function createChat(request: APIRequestContext): Promise<{ id: string; title: string }> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-e2e-notice-")));
  tempRoots.push(root);
  writeFileSync(join(root, "README.md"), "# notice clearance fixture\n", "utf8");
  const project = await request.post("/api/projects", {
    headers: MUTATION_HEADERS,
    data: { path: root, name: "Keiko notice E2E" },
  });
  expect(project.ok()).toBe(true);
  const create = await request.post("/api/chats", {
    headers: MUTATION_HEADERS,
    data: { projectPath: root, title: "E2E notice chat", selectedModel: "e2e-chat-model" },
  });
  expect(create.status()).toBe(201);
  return ((await create.json()) as { chat: { id: string; title: string } }).chat;
}

async function seedMaximizedChat(page: Page, chat: { id: string; title: string }): Promise<void> {
  await page.addInitScript(
    ({ argument: win, storageKeys }) => {
      window.localStorage.setItem("keiko.locale", "en");
      window.localStorage.setItem(storageKeys.workspace, JSON.stringify([win]));
      window.localStorage.removeItem(storageKeys.connections);
    },
    await workspaceStorageArgs(page, {
      id: CHAT_WINDOW_ID,
      type: "chat",
      x: 40,
      y: 48,
      w: 900,
      h: 600,
      z: 10,
      cfg: { chatId: chat.id, title: chat.title },
      max: true,
    }),
  );
}

/** Every sampled point of the element is the element itself or its own content: nothing lies on it.
 * The points near a corner keep 4 px from the side: at 5 % they lay half a pixel inside the rounded
 * outline of a scaled Send button, and WebKit's whole-pixel hit test found the bar behind it. */
async function uncovered(target: Locator): Promise<readonly string[]> {
  return target.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const covered = new Set<string>();
    for (const fy of [0.15, 0.5, 0.85]) {
      const edge = fy === 0.5 ? 0.05 : Math.max(0.05, 4 / box.width);
      for (const fx of [edge, 0.25, 0.5, 0.75, 1 - edge]) {
        const top = document.elementFromPoint(box.left + box.width * fx, box.top + box.height * fy);
        if (top === null) covered.add("outside the viewport");
        else if (!element.contains(top))
          covered.add((top.getAttribute("class") ?? top.tagName).slice(0, 80));
      }
    }
    return [...covered];
  });
}

async function expectComposerClear(
  page: Page,
  window: Locator,
  sendName: RegExp,
  notice?: Locator,
): Promise<void> {
  for (const viewport of VIEWPORTS) {
    await page.setViewportSize(viewport);
    const at = `${String(viewport.width)}x${String(viewport.height)}`;
    if (notice !== undefined) await expect(notice).toBeVisible();
    const send = window.getByRole("button", { name: sendName });
    await expect.poll(() => uncovered(send), { message: `Send at ${at}` }).toEqual([]);
    const composer = window.getByRole("textbox").last();
    await expect.poll(() => uncovered(composer), { message: `composer at ${at}` }).toEqual([]);
  }
}

test("the update notice never covers the Chat composer or its Send button @smoke", async ({
  page,
  request,
}) => {
  await answerWithNewerRelease(page);
  const chat = await createChat(request);
  await seedMaximizedChat(page, chat);
  await page.goto("/");
  const chatWindow = page.getByRole("region", { name: `Chat — ${chat.title}` });
  await expect(chatWindow.getByRole("textbox", { name: "Chat message" })).toBeVisible();
  await expect(page.locator(".update-notice")).toBeVisible();
  await expectComposerClear(page, chatWindow, /^Send message$/u);
});

test("the window limit leaves the front Chat composer and Send button clear @smoke", async ({
  page,
}) => {
  await page.goto("/");
  const launcher = page.getByRole("button", { name: "New chat", exact: true }).first();
  const dialog = page.getByRole("dialog", { name: "New Chat window" });
  const chats = page.getByRole("textbox", { name: "Chat message" });
  const limit = 5;
  for (let opened = 1; opened <= limit + 1; opened += 1) {
    await launcher.click();
    await dialog.getByRole("button", { name: "Open Chat" }).click();
    await expect(dialog).toBeHidden();
    await expect(chats).toHaveCount(Math.min(opened, limit));
  }
  const notice = page.getByRole("alert").filter({ hasText: "5 chats are open" });
  await expect(notice).toBeVisible();
  const chatWindow = page.locator('[data-window-type="chat"][data-top="true"]');
  await expectComposerClear(page, chatWindow, /^Send message$/u, notice);
});

// The row appears whenever Keiko's answer arrives, also in the middle of a sentence.
test("a notice that appears while someone types keeps the text and the caret @smoke", async ({
  page,
  request,
}) => {
  let release = (): void => undefined;
  await answerWithNewerRelease(page, new Promise<void>((resolve) => (release = resolve)));
  const chat = await createChat(request);
  await seedMaximizedChat(page, chat);
  await page.goto("/");
  const message = page.getByRole("textbox", { name: "Chat message" });
  await message.click();
  await page.keyboard.type("Hello wrld");
  for (let step = 0; step < 3; step += 1) await page.keyboard.press("ArrowLeft");
  await expect(page.locator(".update-notice")).toHaveCount(0);
  release();
  await expect(page.locator(".update-notice")).toBeVisible();
  await expect(message).toBeFocused();
  await page.keyboard.type("o");
  await expect(message).toHaveText("Hello world");
});

test("the update notice never covers the Coding Workbench composer @smoke", async ({ page }) => {
  const fixture = await installLiveCodingWorkbenchRuntime(page);
  await answerWithNewerRelease(page);
  await fixture.open();
  await expect(fixture.workbench).toBeVisible();
  await expect(page.locator(".update-notice")).toBeVisible();
  const frame = page.locator(".window").filter({ has: fixture.workbench });
  if ((await frame.getAttribute("data-max")) !== "true") {
    await frame.locator("[data-window-header]").dblclick({ position: { x: 100, y: 16 } });
  }
  await expect(frame).toHaveAttribute("data-max", "true");
  await expectComposerClear(page, frame, /^(Send|Start)/u);
});
