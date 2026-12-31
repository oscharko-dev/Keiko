import { workspaceStorageArgs } from "./support/workspace-storage.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { GitEditorDiffResponse } from "@oscharko-dev/keiko-contracts";
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";

import {
  EDITOR_SELECTORS,
  cleanupEditorWorkspaces,
  collectPageErrors,
  createGitEditorWorkspace,
  openEditorWorkspace,
  openTreeFile,
  type GitEditorWorkspace,
} from "./support/editorWorkspace.js";
import { replaceEditorBuffer } from "./support/editor-chord.js";

const MUTATION_HEADERS = { "X-Keiko-CSRF": "1" };

interface AgentSession {
  readonly workspaceRoot?: unknown;
}

interface CodingContextWireResponse {
  readonly pack?: {
    readonly entries?: readonly { readonly sourceKind?: unknown; readonly id?: unknown }[];
    readonly omissions?: readonly { readonly sourceKind?: unknown; readonly reason?: unknown }[];
  };
}

test.afterEach(() => {
  cleanupEditorWorkspaces();
});

async function connectRepository(
  request: APIRequestContext,
  fixture: GitEditorWorkspace,
): Promise<void> {
  const response = await request.post("/api/projects", {
    headers: MUTATION_HEADERS,
    data: { path: fixture.root, name: "Editor source control 2235" },
  });
  expect(response.ok(), await response.text()).toBe(true);
}

/** Runs a save and expects the server to have kept the earlier text in Local History. */
async function saveProtected(page: Page, save: () => Promise<void>): Promise<void> {
  const answered = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/files/content" &&
      response.request().method() !== "GET",
  );
  await save();
  const body = (await (await answered).json()) as { readonly localHistoryProtection?: unknown };
  expect(body.localHistoryProtection).toEqual({ status: "protected" });
}

async function openFixtureEditor(
  page: Page,
  fixture: GitEditorWorkspace,
  active: string,
): Promise<Locator> {
  const files = await openFixtureFiles(page, fixture);
  const folders: string[] = [];
  for (const segment of active.split("/").slice(0, -1)) {
    folders.push(segment);
    const row = files.locator(`${EDITOR_SELECTORS.treeRow}[data-path="${folders.join("/")}"]`);
    if ((await row.getAttribute("aria-expanded")) !== "true") await row.press("ArrowRight");
  }
  return openTreeFileInEditor(page, files, active);
}

async function openTreeFileInEditor(page: Page, files: Locator, active: string): Promise<Locator> {
  await openTreeFile(files, active);
  await page
    .getByTestId("file-preview-viewer")
    .getByRole("button", { name: "Open in editor" })
    .click();
  const workspace = await openEditorWorkspace(page);
  await expect(workspace.locator('[role="tab"][aria-selected="true"]')).toHaveAttribute(
    "data-tab-file",
    active,
  );
  await expect(workspace.locator(EDITOR_SELECTORS.monaco).first()).toBeVisible();
  return workspace;
}

async function runEditorCommand(page: Page, workspace: Locator, label: string): Promise<void> {
  await workspace.getByRole("textbox", { name: /^Editor:/u }).focus();
  await page.keyboard.press("F1");
  const palette = page.locator(".quick-input-widget");
  await expect(palette).toBeVisible();
  await palette.locator("input").fill(`>${label}`);
  await expect(
    palette.locator(".quick-input-list").getByText(label, { exact: true }).first(),
  ).toBeVisible();
  await page.keyboard.press("Enter");
}

async function placeCursorAtLine(page: Page, workspace: Locator, line: number): Promise<void> {
  const input = workspace.getByRole("textbox", { name: /^Editor:/u });
  await input.focus();
  await page.keyboard.press("Control+Home");
  for (let current = 1; current < line; current += 1) await page.keyboard.press("ArrowDown");
  await expect(workspace.locator('[data-field="cursor"]')).toContainText(`Ln ${String(line)}`);
}

async function liveAgentSessions(
  request: APIRequestContext,
  fixture: GitEditorWorkspace,
): Promise<readonly AgentSession[]> {
  const response = await request.get("/api/editor/agent/sessions");
  expect(response.ok(), await response.text()).toBe(true);
  const body = (await response.json()) as { readonly sessions: readonly AgentSession[] };
  return body.sessions.filter((session) => session.workspaceRoot === fixture.root);
}

/** The kind of every snapshot the page posts, so an agent registration cannot pass unseen. */
function collectSnapshotKinds(page: Page): string[] {
  const kinds: string[] = [];
  page.on("request", (sent) => {
    if (new URL(sent.url()).pathname !== "/api/editor/agent/snapshot") return;
    if (sent.method() !== "POST") return;
    kinds.push((sent.postDataJSON() as { readonly kind?: string }).kind ?? "read");
  });
  return kinds;
}

// Start with the project's Files tree. The preview creates the editor with its real
// window identity and repository binding. Replace the previous server layout by revision.
async function openFixtureFiles(page: Page, fixture: GitEditorWorkspace): Promise<Locator> {
  await connectRepository(page.request, fixture);
  const { root } = fixture;
  const windows = [
    {
      id: "source-control-files-2235",
      type: "files",
      x: 10,
      y: 10,
      w: 440,
      h: 650,
      z: 10,
      cfg: { root },
      max: false,
    },
  ];
  await expect
    .poll(async () => {
      const current = await page.request.get("/api/workspace/state");
      const { workspace } = (await current.json()) as { workspace: { storageId: string } };
      const response = await page.request.put("/api/workspace/state", {
        data: { windows, connections: [] },
        headers: {
          ...MUTATION_HEADERS,
          "If-Match": current.headers().etag ?? "",
          "X-Keiko-Workspace-Storage": workspace.storageId,
        },
      });
      return response.status();
    })
    .toBe(200);
  await page.addInitScript(
    ({ argument, storageKeys }) => {
      if (window.location.protocol === "about:") return;
      window.localStorage.setItem("keiko.theme", "dark");
      window.localStorage.setItem(storageKeys.view, JSON.stringify({ zoom: 1, x: 0, y: 0 }));
      window.localStorage.setItem(storageKeys.workspace, JSON.stringify(argument));
      window.localStorage.removeItem(storageKeys.connections);
    },
    await workspaceStorageArgs(page, windows),
  );
  await page.goto("/");
  const files = page.getByRole("region", { name: /^Files/u });
  await expect(files).toBeVisible();
  return files;
}

async function readStructuredDiff(
  request: APIRequestContext,
  fixture: GitEditorWorkspace,
  scope: "staged" | "unstaged",
): Promise<GitEditorDiffResponse> {
  const query = new URLSearchParams({ root: fixture.root, path: fixture.stagedPath, scope });
  const response = await request.get(`/api/git/diff/structured?${query.toString()}`);
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json()) as GitEditorDiffResponse;
}

test("staged and unstaged gutter channels open the bounded hunk peek", async ({
  page,
  request,
}) => {
  const fixture = createGitEditorWorkspace();
  const errors = collectPageErrors(page);
  const workspace = await openFixtureEditor(page, fixture, fixture.stagedPath);
  const [staged, unstaged] = await Promise.all([
    readStructuredDiff(request, fixture, "staged"),
    readStructuredDiff(request, fixture, "unstaged"),
  ]);
  expect(
    staged.files.some((entry) =>
      entry.hunks.some((hunk) => hunk.lines.some((line) => line.text.includes('staged = "index"'))),
    ),
  ).toBe(true);
  expect(
    unstaged.files.some((entry) =>
      entry.hunks.some((hunk) =>
        hunk.lines.some((line) => line.text.includes('unstaged = "worktree"')),
      ),
    ),
  ).toBe(true);
  // The gutter reads both layers when the file opens.
  await expect(workspace.locator(".keiko-git-gutter-staged").first()).toBeVisible();
  await expect(workspace.locator(".keiko-git-gutter-unstaged").first()).toBeVisible();
  await placeCursorAtLine(page, workspace, 4);
  await runEditorCommand(page, workspace, "Open change hunk");

  const peek = workspace.getByRole("dialog", { name: /Change preview.*Unstaged change/u });
  await expect(peek).toBeVisible();
  await expect(peek).toContainText('unstaged = "worktree"');
  await expect(peek.getByRole("button", { name: "Close change preview" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(peek).toBeHidden();
  expect(errors).toEqual([]);
});

test("on-demand blame opens its commit in the internal Git history", async ({ page }) => {
  const fixture = createGitEditorWorkspace();
  const errors = collectPageErrors(page);
  const workspace = await openFixtureEditor(page, fixture, fixture.blamePath);

  const editorInput = workspace.getByRole("textbox", { name: /^Editor:/u });
  await editorInput.focus();
  await page.keyboard.press("ArrowRight");
  await expect(workspace.locator('[data-field="cursor"]')).toContainText("Ln 1");
  await runEditorCommand(page, workspace, "Toggle line blame");
  await expect(workspace.locator(".keiko-blame-gutter").first()).toBeVisible();
  await runEditorCommand(page, workspace, "Open line commit in Git");

  const git = page
    .locator(".window[data-window-id]")
    .filter({ has: page.getByRole("list", { name: "Commit history" }) });
  await expect(git).toBeVisible();
  await expect(git.getByRole("tab", { name: "History" })).toHaveAttribute("aria-selected", "true");
  await expect(
    git.getByRole("list", { name: "Commit history" }).locator('button[aria-current="true"]'),
  ).toContainText("test: seed source-control fixture");
  await expect(git.getByRole("region", { name: "Commit details" })).toContainText(
    fixture.baseCommit,
  );
  expect(errors).toEqual([]);
});

test("conflict actions are navigable, undoable, and remain buffer-only until save", async ({
  page,
}) => {
  const fixture = createGitEditorWorkspace();
  const errors = collectPageErrors(page);
  const workspace = await openFixtureEditor(page, fixture, fixture.conflictPath);
  const tab = workspace.getByRole("tab", { name: /merge conflicts/u });
  await expect(tab).toHaveAttribute("data-merge-conflicts", "2");
  await runEditorCommand(page, workspace, "Go to next merge conflict");
  await expect(workspace.locator('[data-field="cursor"]')).not.toContainText("Ln 1, Col 1");
  await runEditorCommand(page, workspace, "Go to previous merge conflict");
  await expect(workspace.locator('[data-field="cursor"]')).toContainText("Ln 1, Col 1");
  await runEditorCommand(page, workspace, "Accept incoming change");
  await expect(tab).toHaveAttribute("data-merge-conflicts", "1");
  expect(readFileSync(join(fixture.root, fixture.conflictPath), "utf8")).toBe(
    fixture.conflictDiskContent,
  );

  await workspace.locator(EDITOR_SELECTORS.monaco).first().click();
  await page.keyboard.press("Control+KeyZ");
  await expect(tab).toHaveAttribute("data-merge-conflicts", "2");
  await runEditorCommand(page, workspace, "Accept current change");
  await expect(tab).toHaveAttribute("data-merge-conflicts", "1");
  expect(readFileSync(join(fixture.root, fixture.conflictPath), "utf8")).toBe(
    fixture.conflictDiskContent,
  );

  await saveProtected(page, () =>
    workspace.getByRole("button", { name: "Save", exact: true }).click(),
  );
  await expect(workspace.locator(EDITOR_SELECTORS.saveField)).toHaveText("Saved");
  await expect
    .poll(() => readFileSync(join(fixture.root, fixture.conflictPath), "utf8"))
    .not.toBe(fixture.conflictDiskContent);
  expect(readFileSync(join(fixture.root, fixture.conflictPath), "utf8")).toContain(
    'first = "ours"',
  );
  expect(errors).toEqual([]);
});

test("Files reflects conflict, folder, ignored, and post-save status", async ({ page }) => {
  const fixture = createGitEditorWorkspace();

  const errors = collectPageErrors(page);
  let statusReads = 0;
  page.on("request", (sent) => {
    if (new URL(sent.url()).pathname === "/api/git/status") statusReads += 1;
  });
  const files = await openFixtureFiles(page, fixture);
  const src = files.locator(`${EDITOR_SELECTORS.treeRow}[data-path="src"]`);
  await expect(src.getByTitle(/conflict/u)).toBeVisible();
  // The caret is aria-hidden since #2605 (role="tree" may own only treeitem/group), so it is
  // addressed by selector rather than by role. Expansion is also reachable via Arrow Right.
  await files.locator('button.tr-caret-btn[aria-label="Expand folder: src"]').click();
  const merge = files.locator(`${EDITOR_SELECTORS.treeRow}[data-path="src/merge"]`);
  await expect(merge.getByTitle(/conflict/u)).toBeVisible();
  const nested = files.locator(`${EDITOR_SELECTORS.treeRow}[data-path="src/nested"]`);
  await expect(nested.getByTitle(/Git change/u)).toBeVisible();
  await files.locator('button.tr-caret-btn[aria-label="Expand folder: merge"]').click();
  await expect(files.getByTitle(`Git conflict: ${fixture.conflictPath}`)).toBeVisible();

  await files.locator('button.tr-caret-btn[aria-label="Expand folder: tmp"]').click();
  await expect(
    files.getByRole("treeitem", { name: /^ignored\.log .*Ignored by Git/u }),
  ).toBeVisible();
  await nested.press("ArrowRight");
  const workspace = await openTreeFileInEditor(page, files, fixture.nestedChangedPath);
  const beforeSave = statusReads;
  const pane = workspace.locator(EDITOR_SELECTORS.pane).first();
  await replaceEditorBuffer(page, pane, "export const nested = 2235;\n", fixture.root);
  await saveProtected(page, () => page.keyboard.press("Control+KeyS"));
  await expect(workspace.locator(EDITOR_SELECTORS.saveField)).toHaveText("Saved");
  await expect.poll(() => statusReads).toBeGreaterThan(beforeSave);
  await expect(nested.getByTitle(/Git change/u)).toBeVisible();
  expect(errors).toEqual([]);
});

// ADR-0061: the docked editor is for people. It keeps the content-free safety state of an unsaved
// buffer, and that state never makes it discoverable as an agent session.
test("docked editor registers no agent session and lends its context no editor state", async ({
  page,
  request,
}) => {
  const fixture = createGitEditorWorkspace();
  const errors = collectPageErrors(page);
  const snapshotKinds = collectSnapshotKinds(page);
  const workspace = await openFixtureEditor(page, fixture, fixture.conflictPath);
  const pane = workspace.locator(EDITOR_SELECTORS.pane).first();
  await replaceEditorBuffer(page, pane, "export const unsaved = 2235;\n", fixture.root);
  await expect.poll(() => snapshotKinds).toContain("buffer-snapshot");
  expect(await liveAgentSessions(request, fixture)).toEqual([]);

  const response = await request.post("/api/editor/context", {
    headers: MUTATION_HEADERS,
    data: {
      schemaVersion: "1",
      purpose: "diagnostic",
      root: fixture.root,
      documentPath: fixture.conflictPath,
      queryText: "Explain the current merge conflict",
      changedFiles: [fixture.conflictPath],
    },
  });
  expect(response.status(), await response.text()).toBe(200);
  const body = (await response.json()) as CodingContextWireResponse;
  // Editor state and Git context need an agent session, so the editor's own request carries the
  // focused file alone. The Git context assembly is pinned in codingContextProviders.test.ts.
  const sourceKinds = body.pack?.entries?.map((entry) => entry.sourceKind) ?? [];
  expect(sourceKinds).toContain("files-focus");
  expect(sourceKinds).not.toContain("editor-state");
  expect(sourceKinds).not.toContain("git-context");
  expect(JSON.stringify(body)).not.toContain(fixture.root);
  expect(JSON.stringify(body)).not.toContain("<<<<<<<");
  expect(await liveAgentSessions(request, fixture)).toEqual([]);
  expect(snapshotKinds.filter((kind) => !kind.startsWith("buffer-"))).toEqual([]);
  expect(errors).toEqual([]);
});
