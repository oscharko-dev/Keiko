import { expect, test, type Locator, type Page } from "@playwright/test";
import { deferred } from "../../packages/keiko-server/src/_support.js";
import { cleanupEditorWorkspaces, createGitEditorWorkspace } from "./support/editorWorkspace.js";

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

async function startOnWorktree(page: Page, name: string): Promise<Locator> {
  const { root } = createGitEditorWorkspace();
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
  await expect(location).toBeEnabled();
  await location.click();
  const activation = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/task-workspaces/active" &&
      response.request().method() === "POST",
  );
  await page.getByRole("option", { name: "New local worktree", exact: true }).click();
  expect((await activation).ok()).toBe(true);
  await expect(location).toBeEnabled();
  return workbench;
}

for (const method of ["mouse", "keyboard"] as const) {
  test(`keeps an open Work in menu through a new worktree bind by ${method} @smoke`, async ({
    page,
  }, testInfo) => {
    const workbench = await startOnWorktree(page, `Workbench fixture ${method}`);
    const location = workbench.getByRole("combobox", { name: "Work in" });
    const menu = page.getByRole("listbox", { name: "Work in" });
    const provision = holdWorkspaceResponse(page, "/api/task-workspaces");
    const verify = holdWorkspaceResponse(page, "/api/task-workspaces/reconciliation");
    await Promise.all([provision.install, verify.install]);
    try {
      await activateSelect(page, location, method);
      await expect(menu).toBeVisible();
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
    await expect(location).toBeEnabled();
    await activateSelect(page, location, method);
    await expect(menu.getByRole("option", { name: "Local", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
  });
}
