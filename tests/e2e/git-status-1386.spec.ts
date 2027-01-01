import type { GitRepositoryStatusResponse } from "@oscharko-dev/keiko-contracts";
import { gitStatus } from "./support/git-status.js";
import { workspaceStorageArgs } from "./support/workspace-storage.js";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TAG = "@git-status-1386";
const tempProjects: string[] = [];

test.afterAll(() => {
  for (const root of tempProjects.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

// The server reports canonical paths (macOS resolves `/var/…` to `/private/var/…`), and the mocked
// BFF compares roots exactly, so the fixtures live under the canonical temp directory, as
// `e2eStateDir` does.
function canonicalTempDir(): string {
  return realpathSync(tmpdir());
}

function createProject(): string {
  const root = mkdtempSync(join(canonicalTempDir(), "keiko-e2e-git-"));
  tempProjects.push(root);
  writeFileSync(join(root, "package.json"), '{"name":"old"}\n', "utf8");
  return root;
}

function createNestedProject(): { readonly parent: string; readonly nested: string } {
  const parent = mkdtempSync(join(canonicalTempDir(), "keiko-e2e-git-parent-"));
  const nested = join(parent, "SpringAI Showcase");
  tempProjects.push(parent);
  mkdirSync(nested);
  writeFileSync(join(nested, "pom.xml"), "<project />\n", "utf8");
  return { parent, nested };
}

async function seedFilesWindow(page: Page, root: string, width = 640): Promise<void> {
  await page.addInitScript(
    ({ argument: projectRoot, storageKeys, width: storedWidth }) => {
      window.localStorage.setItem(
        storageKeys.workspace,
        JSON.stringify([
          {
            id: "issue-1386-files",
            type: "files",
            x: 0,
            y: 56,
            w: storedWidth,
            h: 680,
            z: 10,
            cfg: { root: projectRoot },
            max: false,
          },
        ]),
      );
      window.localStorage.removeItem(storageKeys.connections);
    },
    { ...(await workspaceStorageArgs(page, root)), width },
  );
}

function changedGitStatus(root: string, path: string): GitRepositoryStatusResponse {
  return gitStatus(root, "main", [
    {
      path,
      indexStatus: " ",
      worktreeStatus: "M",
      staged: false,
      unstaged: true,
      untracked: false,
      conflicted: false,
    },
  ]);
}

function unavailableGitStatus(root: string): GitRepositoryStatusResponse {
  return {
    schemaVersion: "1",
    root,
    state: "unavailable",
    available: false,
    reason: "not-a-repository",
    detached: false,
    clean: true,
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    conflictedCount: 0,
    changes: [],
    truncated: false,
    maxChanges: 500,
  };
}

// Keeps the status and diff fixtures adjacent so this browser smoke proves the same BFF contract.
async function routeGitBff(page: Page, roots: string[]): Promise<void> {
  await page.route("**/api/git/status**", async (route) => {
    const url = new URL(route.request().url());
    const root = url.searchParams.get("root") ?? "";
    roots.push(root);
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(changedGitStatus(root, "package.json")),
    });
  });

  await page.route("**/api/git/diff**", async (route) => {
    const url = new URL(route.request().url());
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        schemaVersion: "1",
        root: url.searchParams.get("root") ?? "",
        repositoryRoot: url.searchParams.get("root") ?? "",
        state: "available",
        available: true,
        path: url.searchParams.get("path") ?? "",
        scope: "all",
        diff: 'diff --git a/package.json b/package.json\n-{"name":"old"}\n+{"name":"new"}\n',
        truncated: false,
        maxBytes: 131072,
      }),
    });
  });
}

// Same mocked BFF contract as routeGitBff, but parent folders are not repositories and the nested
// project is. This covers the Files window state transition behind issue #1963's Windows screenshot.
async function routeNestedGitBff(
  page: Page,
  nestedRoot: string,
  statusRoots: string[],
  diffRequests: { readonly root: string; readonly path: string }[],
): Promise<void> {
  await page.route("**/api/git/status**", async (route) => {
    const url = new URL(route.request().url());
    const root = url.searchParams.get("root") ?? "";
    statusRoots.push(root);
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(
        root === nestedRoot ? changedGitStatus(root, "pom.xml") : unavailableGitStatus(root),
      ),
    });
  });

  await page.route("**/api/git/diff**", async (route) => {
    const url = new URL(route.request().url());
    const root = url.searchParams.get("root") ?? "";
    const path = url.searchParams.get("path") ?? "";
    diffRequests.push({ root, path });
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        schemaVersion: "1",
        root,
        repositoryRoot: root,
        state: "available",
        available: true,
        path,
        scope: "all",
        diff: "diff --git a/pom.xml b/pom.xml\n-old\n+new\n",
        truncated: false,
        maxBytes: 131072,
      }),
    });
  });
}

test(`Files window shows Git status and opens diff ${TAG}`, async ({ page }) => {
  const root = createProject();
  const statusRoots: string[] = [];
  await seedFilesWindow(page, root);
  await routeGitBff(page, statusRoots);

  await page.goto("/");
  const filesWindow = page.getByRole("region", { name: /^Files/u });
  await expect(filesWindow).toBeVisible();
  await expect(filesWindow.getByText(/Git main 1 changed file/u)).toBeVisible();
  // #2955 follow-up: the row's ACCESSIBLE NAME now spells the status out ("Git modified: …")
  // instead of repeating the bare "M" glyph, which is only the visible short form. Matching the
  // spelled-out name is both current and a stronger assertion — "M" alone also matches a file whose
  // name happens to contain it. The row also carries the file size between the name and the
  // status, so anchor on the spelled-out status phrase with its path rather than on adjacency.
  await expect(
    filesWindow.getByRole("treeitem", { name: /^package\.json .*Git modified: package\.json$/u }),
  ).toBeVisible();

  await filesWindow.getByRole("button", { name: "View Git diff for package.json" }).click();
  await expect(
    page.getByTestId("files-diff-viewer").getByRole("region", { name: "Git diff: package.json" }),
  ).toContainText('{"name":"new"}');
  await expect
    .poll(() => statusRoots.includes(root), { message: "status fetched with selected root" })
    .toBe(true);
});

async function checkFilesTarget(control: Locator): Promise<void> {
  const size = async (): Promise<void> => {
    const box = await control.boundingBox();
    expect(box?.width).toBeGreaterThanOrEqual(24);
    expect(box?.height).toBeGreaterThanOrEqual(24);
  };
  await expect(control).toBeVisible();
  await control.hover();
  await size();
  await control.page().mouse.move(0, 0);
  await control.focus();
  await expect(control).toBeFocused();
  await size();
}

test(`Files window recognizes Git after entering a nested project ${TAG}`, async ({ page }) => {
  const { parent, nested } = createNestedProject();
  const statusRoots: string[] = [];
  const diffRequests: { readonly root: string; readonly path: string }[] = [];
  await seedFilesWindow(page, parent, 320);
  await routeNestedGitBff(page, nested, statusRoots, diffRequests);

  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto("/");
  const filesWindow = page.getByRole("region", { name: /^Files/u });
  await expect(filesWindow).toBeVisible();
  const folder = filesWindow.getByRole("treeitem", { name: "SpringAI Showcase" });
  await expect(folder).toBeVisible();
  const textSize = async (): Promise<number> =>
    folder.evaluate((row) => Number.parseFloat(getComputedStyle(row).fontSize));
  const initial = await textSize();
  await page.addStyleTag({
    content: `:root { font-size: 200%; } .tr-row { font-size: ${String(initial * 2)}px !important; }`,
  });
  expect(await textSize()).toBeGreaterThanOrEqual(initial * 2);
  await expect.poll(async () => (await filesWindow.boundingBox())?.width).toBeLessThanOrEqual(320);
  const refresh = filesWindow.getByRole("button", { name: "Refresh folder", exact: true });
  await checkFilesTarget(refresh);
  // The caret duplicates the row for pointer users. The focused treeitem owns keyboard expansion.
  const caret = filesWindow.locator(
    'button.tr-caret-btn[aria-label="Expand folder: SpringAI Showcase"]',
  );
  await checkFilesTarget(caret);
  await checkFilesTarget(folder);
  await folder.click();

  await expect(filesWindow.getByText(/Git main 1 changed file/u)).toBeVisible();
  await expect(
    filesWindow.getByRole("treeitem", {
      name: /^pom\.xml .*Git modified: SpringAI Showcase\/pom\.xml$/u,
    }),
  ).toBeVisible();

  const diff = filesWindow.getByRole("button", {
    name: "View Git diff for SpringAI Showcase/pom.xml",
  });
  await checkFilesTarget(diff);
  await diff.click();
  await expect(
    page
      .getByTestId("files-diff-viewer")
      .getByRole("region", { name: "Git diff: SpringAI Showcase/pom.xml" }),
  ).toContainText("+new");
  await expect
    .poll(() => statusRoots.includes(nested), { message: "status fetched with nested root" })
    .toBe(true);
  await expect
    .poll(
      () => diffRequests.some((request) => request.root === nested && request.path === "pom.xml"),
      { message: "diff fetched with nested root-relative path" },
    )
    .toBe(true);
});

test.describe("Files touch toolbar", () => {
  test.use({ hasTouch: true, isMobile: true });

  test(`Files actions are visible without hovering on a coarse pointer ${TAG}`, async ({
    page,
  }) => {
    await seedFilesWindow(page, createProject());
    await page.goto("/");
    expect(
      await page.evaluate(() => matchMedia("(hover: none) and (pointer: coarse)").matches),
    ).toBe(true);

    const files = page.getByRole("region", { name: /^Files/u });
    for (const name of ["New file", "New folder", "Refresh folder"]) {
      const action = files.getByRole("button", { name, exact: true });
      await expect(action).toBeVisible();
      await expect(action).toHaveCSS("opacity", "1");
    }
  });
});
