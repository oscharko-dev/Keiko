import { activateWindow } from "./support/window-chrome.js";
import { workspaceStorageArgs } from "./support/workspace-storage.js";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import type { WorkspaceManifest } from "@oscharko-dev/keiko-contracts";
import { validateWorkspaceManifest } from "@oscharko-dev/keiko-contracts/runtime/workspace-manifest";

import {
  cleanupEditorWorkspaces,
  createEditorWorkspace,
  openEditorWorkspace,
  revokeEditorWorkspaceTrust,
} from "./support/editorWorkspace.js";
import { expectEditorWorkspaceRestricted } from "./support/editorWorkspaceTrust.js";
import { editorM11PairingFragment } from "./support/editor-m11-app-session.js";

const MUTATION_HEADERS = { "X-Keiko-CSRF": "1" };
const WORKSPACE_KEY = "keiko.workspace.v4";

async function registerProject(page: Page, root: string, name: string): Promise<void> {
  const response = await page.request.post("/api/projects", {
    headers: MUTATION_HEADERS,
    data: { path: root, name },
  });
  expect(response.ok(), await response.text()).toBe(true);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function manifestFromList(value: unknown, root: string): WorkspaceManifest {
  if (!isRecord(value) || !Array.isArray(value.manifests)) {
    throw new Error("workspace manifest list unavailable");
  }
  for (const candidate of value.manifests as readonly unknown[]) {
    if (!validateWorkspaceManifest(candidate).ok) continue;
    const manifest = candidate as WorkspaceManifest;
    if (manifest.roots.some((entry) => entry.canonicalRoot === root)) return manifest;
  }
  throw new Error("workspace manifest missing");
}

async function addSecondRoot(page: Page, actorRoot: string, projectPath: string): Promise<void> {
  const list = await page.request.get("/api/workspaces");
  expect(list.ok(), await list.text()).toBe(true);
  const manifest = manifestFromList(await list.json(), actorRoot);
  const actor = manifest.roots.find((root) => root.canonicalRoot === actorRoot);
  if (actor === undefined) throw new Error("workspace actor root unavailable");
  const response = await page.request.post(`/api/workspaces/${manifest.workspaceId}/roots`, {
    headers: MUTATION_HEADERS,
    data: {
      dispatch: {
        kind: "workspace-root-dispatch",
        schemaVersion: manifest.schemaVersion,
        workspaceId: manifest.workspaceId,
        manifestRef: manifest.manifestRef,
        manifestRevision: manifest.revision,
        manifestDigest: manifest.manifestDigest,
        rootRef: actor.rootRef,
        rootIdentityDigest: actor.identityDigest,
        operationClass: "mutating",
      },
      projectPath,
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
}

async function seedIssueWindows(page: Page, root: string): Promise<void> {
  await page.addInitScript(
    ({ argument: { key, projectRoot }, storageKeys }) => {
      window.localStorage.setItem("keiko.theme", "dark");
      window.localStorage.setItem(storageKeys.view, JSON.stringify({ zoom: 1, x: 0, y: 0 }));
      window.localStorage.setItem(
        key,
        JSON.stringify([
          {
            id: "issue-2526-editor",
            type: "editor",
            x: 620,
            y: 10,
            w: 960,
            h: 490,
            z: 14,
            cfg: { root: projectRoot },
            max: false,
          },
          {
            id: "issue-2526-git",
            type: "governedGit",
            x: 1100,
            y: 510,
            w: 480,
            h: 460,
            z: 13,
            cfg: { projectPath: projectRoot },
            max: false,
          },
        ]),
      );
    },
    await workspaceStorageArgs(page, { key: WORKSPACE_KEY, projectRoot: root }),
  );
}

// Opening a multi-root editor never raises a trust dialog (ADR-0147 as amended by PR #3685, which
// removed the opening prompt). The catalog settles, no dialog is mounted, and both roots stay
// restricted until a human grants trust through the Workspace Trust management window.
async function expectRestrictedWithoutPrompt(page: Page, harness: IssueHarness): Promise<void> {
  await openEditorWorkspace(page, { dismissTrustPrompt: false });
  await expect(page.getByRole("alertdialog", { name: "Trust this workspace?" })).toHaveCount(0);
  const roots = page.getByRole("tablist", { name: "Editor workspace roots" });
  await expect(roots.getByRole("tab", { name: "Root A Restricted Mode" })).toBeVisible();
  await expect(roots.getByRole("tab", { name: "Root B Restricted Mode" })).toBeVisible();
  await expectEditorWorkspaceRestricted(page.request, harness.rootA.root);
  await expectEditorWorkspaceRestricted(page.request, harness.rootB.root);
}

function requestTargetsRoot(requestUrl: string, route: string, root: string): boolean {
  const url = new URL(requestUrl);
  return url.pathname === route && url.searchParams.get("root") === root;
}

type EditorWorkspaceFixture = ReturnType<typeof createEditorWorkspace>;

interface IssueHarness {
  readonly rootA: EditorWorkspaceFixture;
  readonly rootB: EditorWorkspaceFixture;
}

function createIssueHarness(): IssueHarness {
  const harness = {
    rootA: createEditorWorkspace([
      { path: "src/shared.ts", content: "export const needle = 'root A';\n" },
      { path: "package.json", content: '{"name":"root-a","private":true}\n' },
    ]),
    rootB: createEditorWorkspace([
      { path: "src/shared.ts", content: "export const needle = 'root B';\n" },
      { path: "package.json", content: '{"name":"root-b","private":true}\n' },
    ]),
  };
  for (const { root } of [harness.rootA, harness.rootB]) {
    execFileSync("git", ["init", "--quiet", "--initial-branch=main"], { cwd: root });
  }
  return harness;
}

async function setupIssue(page: Page, harness: IssueHarness): Promise<void> {
  await page.goto(`/${editorM11PairingFragment("2526")}`);
  await expect.poll(() => page.url()).not.toContain("keiko-app-session");
  await registerProject(page, harness.rootA.root, "Root A");
  await registerProject(page, harness.rootB.root, "Root B");
  await addSecondRoot(page, harness.rootA.root, harness.rootB.root);
  await revokeEditorWorkspaceTrust(page.request, harness.rootA.root);
  await revokeEditorWorkspaceTrust(page.request, harness.rootB.root);
  await seedIssueWindows(page, harness.rootA.root);
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto("/");
  await expectRestrictedWithoutPrompt(page, harness);
}

// Header Quick Access and its Cmd/Ctrl+P file picker were retired by the owner decision of
// 2026-09-29 (ADR-0028 amendment, PR #3676). Root-qualified file discovery now belongs to
// Workspace Search alone, so the retired control, shortcut and file/symbol query must stay absent.
async function expectQuickOpenRetired(page: Page): Promise<void> {
  await expect(page.getByRole("button", { name: "Open quick access" })).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+KeyP");
  await expect(page.getByRole("dialog", { name: "Quick access" })).toHaveCount(0);
  await expect(
    page.getByRole("combobox", { name: /workspace file or symbol query/iu }),
  ).toHaveCount(0);
}

async function verifyDiscovery(
  page: Page,
  testInfo: TestInfo,
): Promise<{ readonly search: Locator; readonly editor: Locator }> {
  // "ControlOrMeta", NOT `editorModifier`: this is a PRODUCT shortcut, and the product decides
  // the modifier from `navigator.platform` (useKeyboardShortcuts' detectPlatform), which
  // Playwright's device presets do NOT override — it still reports "MacIntel" on a Mac. The
  // host-derived shorthand therefore agrees with the product on every host. `editorModifier`
  // reads `navigator.userAgent`, which the presets DO force to Windows, so it would send Control
  // to a product waiting for Meta. See support/editor-chord.ts's header for the split.
  await page.keyboard.press("ControlOrMeta+Shift+KeyF");
  const search = page.locator('[data-window-id="search"]');
  const searchStartedAt = Date.now();
  await search.getByRole("searchbox", { name: "Search files and symbols" }).fill("needle");
  await expect(search.getByRole("group", { name: "Root A: src/shared.ts" })).toBeVisible();
  await expect(search.getByRole("group", { name: "Root B: src/shared.ts" })).toBeVisible();
  await testInfo.attach("multi-root-search-latency", {
    body: Buffer.from(`${String(Date.now() - searchStartedAt)} ms\n`, "utf8"),
    contentType: "text/plain",
  });
  await expectQuickOpenRetired(page);
  const editor = page.locator('[data-window-id="issue-2526-editor"]');
  await editor.getByRole("tab", { name: /Root A/u }).click();
  await expect(editor.getByRole("tab", { name: /Root A/u })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  return { search, editor };
}

async function verifySequentialReplace(
  page: Page,
  search: Locator,
  harness: IssueHarness,
): Promise<void> {
  await search.getByLabel("Replacement").fill("thread");
  await search.getByRole("button", { name: "Preview replace" }).click();
  const applyA = search.getByRole("button", { name: "Apply reviewed replace in Root A" });
  const applyB = search.getByRole("button", { name: "Apply reviewed replace in Root B" });
  await expect(applyA).toBeVisible({ timeout: 45_000 });
  await expect(applyB).toBeVisible();
  const appliedA = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/api/editor/workspace-search/replace-apply"),
  );
  await applyA.click();
  expect((await appliedA).ok()).toBe(true);
  await expect(applyA).toBeDisabled();
  expect(readFileSync(join(harness.rootA.root, "src/shared.ts"), "utf8")).toContain("thread");
  expect(readFileSync(join(harness.rootB.root, "src/shared.ts"), "utf8")).toContain("needle");
  const appliedB = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/api/editor/workspace-search/replace-apply"),
  );
  await applyB.click();
  expect((await appliedB).ok()).toBe(true);
  await expect(applyB).toBeDisabled();
  expect(readFileSync(join(harness.rootB.root, "src/shared.ts"), "utf8")).toContain("thread");
}

async function verifyExplicitGitRoot(page: Page, editor: Locator, rootB: string): Promise<void> {
  const git = page.locator('[data-window-id="issue-2526-git"]');
  await activateWindow(git);
  const target = git.getByRole("combobox", { name: "Git root", exact: true });
  await expect(target.getByRole("option", { name: "Root B", exact: true })).toHaveAttribute(
    "value",
    rootB,
  );
  await Promise.all([
    page.waitForRequest((request) => requestTargetsRoot(request.url(), "/api/git/status", rootB)),
    target.selectOption({ label: "Root B" }),
  ]);
  await expect(target).toHaveValue(rootB);
  await expect(editor.getByRole("tab", { name: /Root A/u })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect
    .poll(async () =>
      page.evaluate(
        ({ argument: key }) => {
          const windows = JSON.parse(window.localStorage.getItem(key) ?? "[]") as {
            id: string;
            cfg?: { projectPath?: string };
          }[];
          return windows.find(({ id }) => id === "issue-2526-git")?.cfg?.projectPath;
        },
        await workspaceStorageArgs(page, WORKSPACE_KEY),
      ),
    )
    .toBe(rootB);
}

test.afterEach(() => {
  cleanupEditorWorkspaces();
});

test("search, replace, and bound windows retain explicit root identity and Quick Open stays retired", async ({
  page,
}, testInfo) => {
  const harness = createIssueHarness();
  await setupIssue(page, harness);
  const { search, editor } = await verifyDiscovery(page, testInfo);
  await verifySequentialReplace(page, search, harness);
  await verifyExplicitGitRoot(page, editor, harness.rootB.root);
});
