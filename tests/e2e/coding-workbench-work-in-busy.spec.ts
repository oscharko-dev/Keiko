import { expect, test, type Locator, type Page, type Response } from "@playwright/test";
import { deferred } from "../../packages/keiko-server/src/_support.js";
import { pairBrowserPage } from "./support/browser-pairing.js";
import { cleanupEditorWorkspaces, createGitEditorWorkspace } from "./support/editorWorkspace.js";
import { FILE_HISTORY_APP_SESSION_LAUNCHER_SECRET } from "./support/file-history-2531.js";
import { workspaceStorageArgs } from "./support/workspace-storage.js";

test.afterEach(cleanupEditorWorkspaces);

type InputMethod = "mouse" | "keyboard";

interface HeldWorkspaceResponse {
  readonly install: ReturnType<Page["route"]>;
  readonly arrived: Promise<number>;
  readonly release: () => void;
}

function holdWorkspaceResponse(page: Page, pathname: string): HeldWorkspaceResponse {
  const arrived = deferred<number>();
  const release = deferred<undefined>();
  let held = false;
  const install = page.route(
    (url) => url.pathname === pathname,
    async (route) => {
      if (held || route.request().method() !== "POST") return route.fallback();
      held = true;
      // Serve the real response after the test has observed the pending UI.
      const response = await route.fetch();
      arrived.resolve(response.status());
      await release.promise;
      await route.fulfill({ response });
    },
  );
  return {
    install,
    arrived: arrived.promise,
    release: (): void => {
      release.resolve(undefined);
    },
  };
}

async function activateSelect(page: Page, select: Locator, method: InputMethod): Promise<void> {
  if (method === "keyboard") {
    await select.focus();
    await page.keyboard.press("ArrowDown");
    return;
  }
  const bounds = await select.boundingBox();
  if (bounds === null) throw new Error("The Work in control is unavailable.");
  await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
}

/**
 * Opens "Work in" once it takes input. A bind is followed by further reads of the server, and each
 * one makes the control busy again for a moment, so one look at an enabled control does not say that
 * the next press is taken: a press that meets a busy control is ignored by design.
 */
async function openWhenReady(
  page: Page,
  select: Locator,
  method: InputMethod,
  option: string,
): Promise<void> {
  const shown = page
    .getByRole("listbox", { name: "Work in" })
    .getByRole("option", { name: option, exact: true });
  await expect(async () => {
    if (!(await shown.isVisible())) await activateSelect(page, select, method);
    await expect(shown).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
}

async function startOnWorktree(
  page: Page,
  name: string,
  root = createGitEditorWorkspace().root,
): Promise<{ readonly workbench: Locator; readonly workspaceId: string }> {
  const project = await page.request.post("/api/projects", {
    headers: { "X-Keiko-CSRF": "1" },
    data: { path: root, name },
  });
  expect(project.ok()).toBe(true);
  await page.addInitScript(() => {
    localStorage.setItem("keiko.locale", "en");
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Coding Workbench", exact: true }).click();
  const workbench = page.locator('[data-window-id="coding"]');
  const repository = workbench.getByRole("combobox", { name: "Choose coding repository" });
  await expect(repository).toBeEnabled();
  if (!(await repository.textContent())?.includes(name)) {
    await repository.click();
    await page.getByRole("option", { name, exact: true }).click();
  }
  const location = workbench.getByRole("combobox", { name: "Work in" });
  await openWhenReady(page, location, "mouse", "New local worktree");
  const activation = waitForActivation(page);
  await page.getByRole("option", { name: "New local worktree", exact: true }).click();
  const workspaceId = await activatedWorkspace(activation);
  await expect(location).toBeEnabled();
  return { workbench, workspaceId };
}

for (const method of ["mouse", "keyboard"] as const) {
  test(`keeps an open Work in menu through a new worktree bind by ${method} @smoke`, async ({
    page,
  }, testInfo) => {
    const { workbench } = await startOnWorktree(page, `Workbench fixture ${method}`);
    const location = workbench.getByRole("combobox", { name: "Work in" });
    const menu = page.getByRole("listbox", { name: "Work in" });
    const provision = holdWorkspaceResponse(page, "/api/task-workspaces");
    const verify = holdWorkspaceResponse(page, "/api/task-workspaces/reconciliation");
    await Promise.all([provision.install, verify.install]);
    try {
      await openWhenReady(page, location, method, "New local worktree");
      // Dispatch the same New task action while leaving pointer and keyboard focus in the menu.
      // This separates the busy transition from outside-press dismissal.
      await workbench.getByRole("button", { name: "New task", exact: true }).evaluate((button) => {
        if (!(button instanceof HTMLButtonElement)) throw new Error("New task is unavailable.");
        button.click();
      });
      expect(await provision.arrived).toBeLessThan(300);
      await expect(location).toHaveAttribute("aria-busy", "true");
      expect.soft(await menu.isVisible()).toBe(true);
      await workbench.screenshot({ path: testInfo.outputPath(`work-in-${method}-provision.png`) });
      await page.keyboard.press("Escape");
      await expect(menu).toBeHidden();
      await activateSelect(page, location, method);
      await expect(menu).toBeHidden();
      provision.release();
      expect(await verify.arrived).toBeLessThan(300);
      await expect(location).toHaveAttribute("aria-busy", "true");
      await activateSelect(page, location, method);
      await expect(menu).toBeHidden();
    } finally {
      provision.release();
      verify.release();
    }
    // A press taken while busy must not open the menu later on its own.
    await expect(menu).toBeHidden();
    await openWhenReady(page, location, method, "Local");
    await page.keyboard.press("Escape");
  });
}

function waitForActivation(page: Page): Promise<Response> {
  return page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/task-workspaces/active" &&
      response.request().method() === "POST",
  );
}

async function activatedWorkspace(activation: Promise<Response>): Promise<string> {
  const reply = await activation;
  expect(reply.ok()).toBe(true);
  const { instance } = (await reply.json()) as { instance: { workspaceId: string } };
  expect(instance.workspaceId).toBeTruthy();
  return instance.workspaceId;
}

async function saveChatDraft(page: Page, root: string, title: string): Promise<void> {
  const created = await page.request.post("/api/chats", {
    headers: { "X-Keiko-CSRF": "1" },
    data: { projectPath: root, title, selectedModel: "e2e-chat-model" },
  });
  expect(created.status()).toBe(201);
  const { chat } = (await created.json()) as { chat: { id: string } };
  await page.addInitScript(
    ({ argument, storageKeys }) => {
      if (localStorage.getItem(storageKeys.workspace) !== null) return;
      localStorage.setItem("keiko.locale", "en");
      localStorage.setItem(storageKeys.workspace, JSON.stringify([argument]));
    },
    await workspaceStorageArgs(page, {
      id: "restart-" + chat.id,
      type: "chat",
      x: 40,
      y: 48,
      w: 900,
      h: 700,
      z: 10,
      cfg: { chatId: chat.id, title },
      max: true,
    }),
  );
  await page.goto("/");
  const message = page.getByRole("textbox", { name: "Chat message" });
  const put = page.waitForResponse(
    (response) => response.url().endsWith("/draft") && response.request().method() === "PUT",
  );
  await message.fill(title + " unsent");
  expect((await put).ok()).toBe(true);
}

async function switchToNextTask(
  page: Page,
  workbench: Locator,
  composer: Locator,
): Promise<string> {
  const location = workbench.getByRole("combobox", { name: "Work in" });
  const bind = holdWorkspaceResponse(page, "/api/task-workspaces/active");
  await bind.install;
  const active = waitForActivation(page);
  try {
    await workbench.getByRole("button", { name: "New task", exact: true }).click();
    expect(await bind.arrived).toBe(200);
    await expect(location).toHaveAttribute("aria-busy", "true");
  } finally {
    bind.release();
  }
  const next = await activatedWorkspace(active);
  await expect(location).not.toHaveAttribute("aria-busy", "true");
  await expect(composer).toHaveValue("");
  return next;
}

async function writeWorkbenchDraft(page: Page, composer: Locator, text: string): Promise<void> {
  const saved = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname.startsWith("/api/coding-workbench/drafts/") &&
      response.request().method() === "PUT" &&
      (response.request().postData() ?? "").includes(`"text":${JSON.stringify(text)}`),
  );
  await composer.fill(text);
  expect((await saved).ok()).toBe(true);
}

test("keeps the next task and two isolated Chat drafts across a slow worktree switch @smoke", async ({
  page,
  browser,
  baseURL,
}) => {
  const { root } = createGitEditorWorkspace();
  if (baseURL === undefined) throw new Error("Chat contexts need the test server origin.");
  // Each Chat owns its layout. Pair both before a run can retire the lab's launcher handoffs.
  const blank = { baseURL, storageState: { cookies: [], origins: [] } };
  const left = await browser.newContext(blank);
  const right = await browser.newContext(blank);
  try {
    const first = await left.newPage();
    const second = await right.newPage();
    await pairBrowserPage(second, FILE_HISTORY_APP_SESSION_LAUNCHER_SECRET);
    await pairBrowserPage(first, FILE_HISTORY_APP_SESSION_LAUNCHER_SECRET);
    const { workbench, workspaceId } = await startOnWorktree(page, "Workbench draft switch", root);
    const composer = workbench.getByLabel("Task instructions");
    const next = await switchToNextTask(page, workbench, composer);
    expect(next).not.toBe(workspaceId);
    try {
      await writeWorkbenchDraft(page, composer, "Next task instructions");
      await saveChatDraft(first, root, "Chat A");
      await saveChatDraft(second, root, "Chat B");
      await page.reload();
      await expect(composer).toHaveValue("Next task instructions");
      // The draft belongs to the window, so the active task is read from the server.
      const current = await page.request.get("/api/task-workspaces/active");
      expect(current.ok()).toBe(true);
      const { active } = (await current.json()) as {
        active: { instance: { workspaceId: string } } | null;
      };
      expect(active?.instance.workspaceId).toBe(next);
      const listed = await page.request.get("/api/task-workspaces");
      expect(listed.ok()).toBe(true);
      const { instances } = (await listed.json()) as { instances: { workspaceId: string }[] };
      expect(instances.map((tree) => tree.workspaceId)).toEqual(
        expect.arrayContaining([workspaceId, next]),
      );
      for (const [tab, title] of [
        [first, "Chat A"],
        [second, "Chat B"],
      ] as const) {
        await tab.reload();
        await expect(tab.getByRole("textbox", { name: "Chat message" })).toHaveText(
          title + " unsent",
        );
      }
    } finally {
      // The first Workbench window shares its draft store with the rest of the smoke suite.
      if ((await composer.inputValue()) !== "") await writeWorkbenchDraft(page, composer, "");
    }
  } finally {
    await Promise.all([left.close(), right.close()]);
  }
});
