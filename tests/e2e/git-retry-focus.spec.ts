import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";

import { cleanupEditorWorkspaces, createEditorWorkspace } from "./support/editorWorkspace.js";
import { workspaceStorageArgs } from "./support/workspace-storage.js";

const REPOSITORY_NAME = "Git retry fixture";

const MUTATION_HEADERS = { "X-Keiko-CSRF": "1", "Content-Type": "application/json" };
const registeredRoots: string[] = [];

// This server outlives the browser context. A registration left behind would show the same name
// twice in the next repetition, so it is retired before its folder.
test.afterEach(async ({ request }) => {
  try {
    for (const root of registeredRoots.splice(0)) {
      const removed = await request.delete("/api/projects", {
        params: { path: root },
        headers: MUTATION_HEADERS,
      });
      expect.soft(removed.status(), await removed.text()).toBe(204);
    }
  } finally {
    cleanupEditorWorkspaces();
  }
});

function stagedRepository(): string {
  const { root } = createEditorWorkspace([{ path: "note.txt", content: "initial\n" }]);
  const git = (args: readonly string[]): void => {
    execFileSync("git", args, { cwd: root });
  };
  git(["init", "-q", "-b", "feature/retry"]);
  git(["config", "core.hooksPath", ".git/disabled-hooks"]);
  git(["add", "--", "note.txt"]);
  git([
    "-c",
    "commit.gpgsign=false",
    "-c",
    "user.name=Keiko E2E",
    "-c",
    "user.email=keiko@example.invalid",
    "commit",
    "-qm",
    "test: seed retry fixture",
  ]);
  writeFileSync(join(root, "note.txt"), "staged\n");
  git(["add", "--", "note.txt"]);
  return root;
}

async function registerRepository(
  request: APIRequestContext,
  root: string,
  name: string,
): Promise<void> {
  const registration = await request.post("/api/projects", {
    headers: MUTATION_HEADERS,
    data: { path: root, name },
  });
  await expect(registration).toBeOK();
  registeredRoots.push(root);
}

async function seedUnconnectedGit(page: Page): Promise<void> {
  // The chat reads the models, then the projects, and opens the newest one for every window. When the
  // models cannot be read it never gets that far, so the Git window keeps asking for a repository
  // however slow the machine is.
  await page.route(/\/api\/models(?:\?|$)/u, (route) => route.abort("connectionreset"));
  await page.addInitScript(
    ({ storageKeys }) => {
      if (window.sessionStorage.getItem("git-retry-seeded") === "yes") return;
      window.sessionStorage.setItem("git-retry-seeded", "yes");
      window.localStorage.setItem(
        storageKeys.workspace,
        JSON.stringify([
          {
            id: "git-retry",
            type: "governedGit",
            x: 24,
            y: 24,
            w: 1050,
            h: 700,
            z: 10,
            cfg: {},
            max: true,
          },
        ]),
      );
      window.localStorage.removeItem(storageKeys.connections);
    },
    await workspaceStorageArgs(page, undefined),
  );
}

// Interrupt the initial transport and briefly hold the retry so focus can be checked while busy.
// The retry resumes to the real BFF and receives its actual response.
async function interruptRead(
  page: Page,
  path: string,
  method: string,
): Promise<(retry: Locator) => Promise<void>> {
  let acceptingRetry = false;
  let forward!: () => void;
  const release = new Promise<void>((resolve) => {
    forward = resolve;
  });
  await page.route(`**${path}`, async (route) => {
    if (route.request().method() !== method) return route.fallback();
    if (!acceptingRetry) return route.abort("connectionreset");
    await release;
    await route.continue();
  });
  return async (retry) => {
    await expect(retry).toBeVisible();
    await retry.focus();
    await expect(retry).toBeFocused();
    acceptingRetry = true;
    try {
      await page.keyboard.press("Enter");
      await expect(retry).toBeFocused();
      await expect(retry).toHaveAttribute("aria-disabled", "true");
    } finally {
      forward();
    }
    await expect(retry).toBeHidden();
  };
}

test("Git repository list and commit preview keep Retry focused @smoke", async ({
  page,
  request,
}) => {
  await registerRepository(request, stagedRepository(), REPOSITORY_NAME);
  await seedUnconnectedGit(page);
  const retryList = await interruptRead(page, "/api/projects", "GET");
  await page.goto("/");
  const git = page.getByRole("region", { name: /^Git\b/u });
  await retryList(git.getByRole("button", { name: "Retry", exact: true }));

  const retryPreview = await interruptRead(page, "/api/git-delivery/commit/preview", "POST");
  await git.getByRole("button", { name: new RegExp(`^${REPOSITORY_NAME}`, "u") }).click();
  await retryPreview(git.getByRole("button", { name: "Retry preview", exact: true }));
});

test("closing Git keeps the registration until removal is confirmed", async ({ page, request }) => {
  const root = stagedRepository();
  await registerRepository(request, root, REPOSITORY_NAME);
  await seedUnconnectedGit(page);
  await page.goto("/");
  const git = page.getByRole("region", { name: /^Git\b/u });
  await git.getByRole("button", { name: new RegExp(`^${REPOSITORY_NAME}`, "u") }).click();
  await git.getByRole("button", { name: "Close repository" }).click();
  const remove = git.getByRole("button", { name: `Remove ${REPOSITORY_NAME} from Keiko` });
  await expect(remove).toBeVisible();
  await expect(git.getByRole("combobox", { name: "Repository" })).toHaveCount(0);
  const { storageKeys } = await workspaceStorageArgs(page, undefined);
  await expect
    .poll(() => page.evaluate((key) => localStorage.getItem(key), storageKeys.workspace))
    .toContain('"repositoryClosed":true');
  await page.reload();
  await remove.click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText(root);
  const deletion = page.waitForResponse(
    (response) =>
      response.request().method() === "DELETE" &&
      new URL(response.url()).pathname === "/api/projects",
  );
  await dialog.getByRole("button", { name: "Remove", exact: true }).click();
  expect((await deletion).status()).toBe(204);
  registeredRoots.splice(registeredRoots.indexOf(root), 1);
  await expect(remove).toHaveCount(0);
});

// The list grows with every folder a person opened. Taller than the window, it has to scroll in both
// directions: centred content once left the actions and the first repositories above the top edge,
// where no scrolling reaches.
test("a long repository list keeps the actions and every repository in reach @smoke", async ({
  page,
  request,
}) => {
  const names = Array.from({ length: 14 }, (_, index) => `Long list ${String(index + 1)}`);
  for (const name of names) {
    const { root } = createEditorWorkspace([{ path: "note.txt", content: "x\n" }]);
    await registerRepository(request, root, name);
  }
  await seedUnconnectedGit(page);
  const retryList = await interruptRead(page, "/api/projects", "GET");
  await page.goto("/");
  const git = page.getByRole("region", { name: /^Git\b/u });
  await retryList(git.getByRole("button", { name: "Retry", exact: true }));
  const rows = git.getByRole("list").getByRole("button", { name: /^Long list/u });
  await expect(rows.filter({ hasText: "Long list" })).toHaveCount(names.length);

  await rows.last().scrollIntoViewIfNeeded();
  await expect(rows.last()).toBeInViewport({ ratio: 1 });
  await rows.first().scrollIntoViewIfNeeded();
  await expect(rows.first()).toBeInViewport({ ratio: 1 });
  for (const name of ["Connect repository", "Clone from URL"]) {
    const action = git.getByRole("button", { name, exact: true });
    await action.scrollIntoViewIfNeeded();
    await expect(action).toBeInViewport({ ratio: 1 });
  }
});
