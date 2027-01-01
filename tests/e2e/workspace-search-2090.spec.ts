import { workspaceStorageArgs } from "./support/workspace-storage.js";
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  cleanupEditorWorkspaces,
  collectPageErrors,
  EDITOR_SELECTORS,
  firstPane,
  openEditorWorkspace,
  paneCount,
} from "./support/editorWorkspace.js";
import { replaceEditorBuffer } from "./support/editor-chord.js";
import { deferred } from "../../packages/keiko-server/src/_support.js";

const MUTATION_HEADERS = { "X-Keiko-CSRF": "1" };
const EVIDENCE_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "docs",
  "release",
  "2090-workspace-search-evidence.json",
);

const tempProjects: string[] = [];

interface WorkspaceSearchResponse {
  readonly results: readonly {
    readonly path: string;
    readonly lineRange: { readonly startLine: number; readonly endLine: number };
  }[];
  readonly truncated: boolean;
  readonly filesScanned: number;
  readonly elapsedMs: number;
}

function resolveCommit(): string {
  const fromEnv = process.env.GITHUB_SHA ?? process.env.KEIKO_PERF_COMMIT;
  if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv;
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

function percentile(values: readonly number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return Math.round(sorted[Math.max(0, Math.min(sorted.length - 1, rank - 1))] ?? 0);
}

function createWorkspace(name: string): string {
  const root = mkdtempSync(join(tmpdir(), `keiko-2090-${name}-`));
  tempProjects.push(root);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(
    join(root, "src", "search-target.ts"),
    `export function searchTarget(): string {
  return "workspaceSearchNeedle";
}
`,
    "utf8",
  );
  writeFileSync(
    join(root, "src", "replace-target.ts"),
    `export const replaceTarget = "replaceNeedle";
`,
    "utf8",
  );
  writeFileSync(
    join(root, "src", "closed-replace.ts"),
    `export const closedReplaceTarget = "replaceNeedle";
`,
    "utf8",
  );
  writeFileSync(
    join(root, "src", "quick.ts"),
    `export const quickAccessValue = "quickAccessNeedle";
`,
    "utf8",
  );
  for (let index = 0; index < 40; index += 1) {
    writeFileSync(
      join(root, "src", `bulk-${String(index).padStart(2, "0")}.ts`),
      `export const bulk${String(index)} = "boundedNeedle";
`,
      "utf8",
    );
  }
  return root;
}

async function ensureProject(request: APIRequestContext, root: string): Promise<void> {
  const response = await request.post("/api/projects", {
    headers: MUTATION_HEADERS,
    data: { path: root, name: "Keiko 2090 E2E" },
  });
  expect(response.ok(), await response.text()).toBe(true);
}

async function workspaceSearch(
  request: APIRequestContext,
  root: string,
  query: string,
  maxResults: number,
): Promise<WorkspaceSearchResponse> {
  const response = await request.post("/api/editor/workspace-search", {
    headers: MUTATION_HEADERS,
    data: {
      root,
      query,
      mode: "literal",
      caseSensitive: false,
      includeGlobs: [],
      excludeGlobs: [],
      maxResults,
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()) as WorkspaceSearchResponse;
}

async function seedWindows(page: Page, windows: readonly Record<string, unknown>[]): Promise<void> {
  await page.addInitScript(
    ({ argument: entries, storageKeys }) => {
      window.localStorage.setItem("keiko.theme", "dark");
      window.localStorage.setItem(storageKeys.view, JSON.stringify({ zoom: 1, x: 0, y: 0 }));
      window.localStorage.setItem(storageKeys.workspace, JSON.stringify(entries));
      window.localStorage.removeItem(storageKeys.connections);
    },
    await workspaceStorageArgs(page, windows),
  );
}

// The APP-SHELL shortcuts below are product shortcuts, and the product resolves their modifier from
// `navigator.platform` (useKeyboardShortcuts' detectPlatform). Playwright's device presets override
// the userAgent but NOT navigator.platform, so on a Mac the page still reports "MacIntel" and the
// product waits for metaKey — which is exactly what the host-derived "ControlOrMeta" sends.
// `editorModifier` reads the userAgent and would send Control here, failing on every real Mac.
// It is the right helper for MONACO chords only; see support/editor-chord.ts.
const SHELL_CHORD_MODIFIER = "ControlOrMeta";

async function waitForShell(page: Page): Promise<void> {
  await expect(page.getByRole("main", { name: "Workspace surface" })).toBeVisible();
}

async function openSearchPanel(page: Page): Promise<Locator> {
  await waitForShell(page);
  const searchbox = page.getByRole("searchbox", { name: "Search files and symbols" });
  // The shell loads its key bindings after the workspace surface is on screen, so a chord pressed
  // at once can be lost. Opening the search again only focuses it.
  await expect(async () => {
    await page.keyboard.press(`${SHELL_CHORD_MODIFIER}+Shift+KeyF`);
    await expect(searchbox).toBeEnabled({ timeout: 1_000 });
  }).toPass();
  return searchbox;
}

async function openWorkspaceCommands(page: Page): Promise<Locator> {
  await waitForShell(page);
  await page.keyboard.press(`${SHELL_CHORD_MODIFIER}+Shift+KeyP`);
  const input = page.getByRole("combobox", { name: "Command query" });
  await expect(input).toBeVisible();
  return input;
}

// Monaco tags its two side-by-side panes `.original-in-monaco-diff-editor` / `-modified-`, so the
// before/after text can be asserted directly instead of depending on which file is selected first.
async function expectReplacePreviewDiff(diffEditor: Locator): Promise<void> {
  const page = diffEditor.page();
  await expect(diffEditor).toBeVisible();
  await expect(page.getByTestId("keiko-diff-file")).toHaveCount(2);
  await page.getByTestId("keiko-diff-file").filter({ hasText: "replace-target.ts" }).click();
  await expect(
    diffEditor.locator(".original-in-monaco-diff-editor .view-line", { hasText: "replaceNeedle" }),
  ).toBeVisible();
  await expect(
    diffEditor.locator(".modified-in-monaco-diff-editor .view-line", { hasText: "replaceDone" }),
  ).toBeVisible();
}

test.afterAll(() => {
  cleanupEditorWorkspaces();
  while (tempProjects.length > 0) {
    const root = tempProjects.pop();
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
  }
});

test("workspace search route records bounded latency and result evidence @release-evidence", async ({
  request,
}) => {
  const root = createWorkspace("perf");
  await ensureProject(request, root);
  const runs = Number.parseInt(process.env.KEIKO_PERF_RUNS ?? "3", 10);
  const samples: number[] = [];
  const resultCounts: number[] = [];
  for (let index = 0; index < Math.max(1, runs); index += 1) {
    const started = performance.now();
    const body = await workspaceSearch(request, root, "boundedNeedle", 12);
    samples.push(Math.round(performance.now() - started));
    resultCounts.push(body.results.length);
    expect(body.results.length).toBeLessThanOrEqual(12);
    expect(body.truncated).toBe(true);
  }
  const evidence = {
    schemaVersion: 1,
    issue: 2090,
    commit: resolveCommit(),
    measuredAtIso: new Date().toISOString(),
    workspaceSearch: {
      runs: samples.length,
      budgetP50Ms: 200,
      budgetP95Ms: 500,
      p50Ms: percentile(samples, 50),
      p95Ms: percentile(samples, 95),
      maxResultsRequested: 12,
      maxObservedResultCount: Math.max(...resultCounts),
      resultBoundHeld: resultCounts.every((count) => count <= 12),
    },
  };
  expect(evidence.workspaceSearch.p50Ms).toBeLessThanOrEqual(evidence.workspaceSearch.budgetP50Ms);
  expect(evidence.workspaceSearch.p95Ms).toBeLessThanOrEqual(evidence.workspaceSearch.budgetP95Ms);
  expect(evidence.workspaceSearch.resultBoundHeld).toBe(true);
  writeFileSync(EVIDENCE_PATH, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
});

test("workspace search panel opens a result at its reported start line", async ({
  page,
  request,
}) => {
  const root = createWorkspace("search-ui");
  await ensureProject(request, root);
  const searchResponse = await workspaceSearch(request, root, "workspaceSearchNeedle", 5);
  const reportedRange = searchResponse.results.find(
    (result) => result.path === "src/search-target.ts",
  )?.lineRange;
  expect(reportedRange).toBeDefined();
  if (reportedRange === undefined) return;
  const pageErrors = collectPageErrors(page);
  // Workspace search is root-bound. Give the shell a deterministic editor owner rather than
  // relying on the most recently registered project to supply an implicit search root.
  await seedWindows(page, [
    {
      id: "editor-2090-search",
      type: "editor",
      x: 24,
      y: 24,
      w: 760,
      h: 620,
      z: 10,
      cfg: { root, file: "src/search-target.ts", openFiles: ["src/search-target.ts"] },
      max: false,
    },
  ]);
  await page.goto("/");
  const searchbox = await openSearchPanel(page);
  await searchbox.fill("workspaceSearchNeedle");
  await expect(page.getByRole("group", { name: "src/search-target.ts" })).toBeVisible();
  const option = page.getByRole("option").filter({ hasText: "workspaceSearchNeedle" }).first();
  await expect(option).toBeVisible();
  await option.click();
  await expect(page.locator(EDITOR_SELECTORS.workspace).first()).toBeVisible();
  await expect(page.getByRole("tab", { name: /search-target\.ts/ })).toBeVisible();
  const cursorField = firstPane(page.locator(EDITOR_SELECTORS.workspace).first()).locator(
    `${EDITOR_SELECTORS.statusBar} [data-field="cursor"]`,
  );
  await expect(cursorField).toHaveAttribute("aria-label", /^Line \d+, column \d+$/u);
  const label = await cursorField.getAttribute("aria-label");
  const line = Number(/^Line (\d+), column \d+$/u.exec(label ?? "")?.[1] ?? "0");
  expect(line).toBe(reportedRange.startLine);
  expect(pageErrors).toEqual([]);
});

test("the first search from inside the editor takes the typed words, not the document", async ({
  page,
  request,
}) => {
  const root = createWorkspace("search-focus");
  await ensureProject(request, root);
  await seedWindows(page, [
    {
      id: "editor-2090-focus",
      type: "editor",
      x: 24,
      y: 24,
      w: 760,
      h: 620,
      z: 10,
      cfg: { root, file: "src/search-target.ts", openFiles: ["src/search-target.ts"] },
      max: false,
    },
  ]);
  await page.goto("/");
  const pane = firstPane(await openEditorWorkspace(page));
  await pane.locator(".monaco-editor .view-line").first().click();
  const searchbox = page.getByRole("searchbox", { name: "Search files and symbols" });
  await page.keyboard.press(`${SHELL_CHORD_MODIFIER}+Shift+KeyF`);
  // The panel is loaded for the first time here, which is when the words went into the document.
  await expect(searchbox).toBeFocused();
  await page.keyboard.type("workspaceSearchNeedle");
  await expect(searchbox).toHaveValue("workspaceSearchNeedle");
  await expect(pane.locator(".ed-tab")).not.toHaveAttribute("data-dirty", "true");
});

test("replace preview applies closed files and dirty open buffers only after confirmation", async ({
  page,
  request,
}) => {
  const root = createWorkspace("replace-ui");
  await ensureProject(request, root);
  const pageErrors = collectPageErrors(page);
  await seedWindows(page, [
    {
      id: "editor-2090",
      type: "editor",
      x: 24,
      y: 24,
      w: 760,
      h: 620,
      z: 10,
      cfg: { root, file: "src/replace-target.ts", openFiles: ["src/replace-target.ts"] },
      max: false,
    },
  ]);
  await page.goto("/");
  const workspace = await openEditorWorkspace(page);
  await replaceEditorBuffer(
    page,
    firstPane(workspace),
    `export const replaceTarget = "replaceNeedle";
export const unsavedOnly = true;
`,
    root,
  );
  const searchbox = await openSearchPanel(page);
  await searchbox.fill("replaceNeedle");
  await page.getByLabel("Replacement").fill("replaceDone");
  await page.getByRole("button", { name: "Preview replace" }).click();
  await expect(page.getByText("2 replacements across 2 files.")).toBeVisible();
  expect(readFileSync(join(root, "src", "replace-target.ts"), "utf8")).toContain("replaceNeedle");
  expect(readFileSync(join(root, "src", "closed-replace.ts"), "utf8")).toContain("replaceNeedle");
  await expectReplacePreviewDiff(page.getByTestId("keiko-diff-editor"));
  await page.getByRole("button", { name: "Apply reviewed replace" }).click();
  await expect(page.getByText("2 files applied.")).toBeVisible();
  await expect(
    workspace.locator(".monaco-editor .view-line").filter({ hasText: "replaceDone" }),
  ).toBeVisible();
  expect(readFileSync(join(root, "src", "replace-target.ts"), "utf8")).toContain("replaceNeedle");
  expect(readFileSync(join(root, "src", "closed-replace.ts"), "utf8")).toContain("replaceDone");
  expect(pageErrors).toEqual([]);
});

async function holdFirstReplacePreview(page: Page): Promise<{
  readonly arrived: Promise<undefined>;
  readonly release: () => void;
  readonly dispose: () => Promise<void>;
}> {
  const match = (url: URL): boolean =>
    url.pathname === "/api/editor/workspace-search/replace-preview";
  const arrived = deferred<undefined>();
  const release = deferred<undefined>();
  let first = true;
  await page.route(match, async (route) => {
    if (!first) return route.continue();
    first = false;
    const response = await route.fetch();
    arrived.resolve(undefined);
    await release.promise;
    await route.fulfill({ response });
  });
  return {
    arrived: arrived.promise,
    release: (): void => {
      release.resolve(undefined);
    },
    dispose: async (): Promise<void> => {
      release.resolve(undefined);
      await page.unroute(match);
    },
  };
}

test("replace applies the current review when an earlier preview arrives late", async ({
  page,
  request,
}) => {
  const root = createWorkspace("replace-review-order");
  await ensureProject(request, root);
  await seedWindows(page, [
    {
      id: "editor-2090-review-order",
      type: "editor",
      x: 24,
      y: 24,
      w: 760,
      h: 620,
      z: 10,
      cfg: { root, file: "src/search-target.ts", openFiles: ["src/search-target.ts"] },
      max: false,
    },
  ]);
  await page.goto("/");
  const search = await openSearchPanel(page);
  await search.fill("replaceNeedle");
  const replacement = page.getByLabel("Replacement");
  const preview = page.getByRole("button", { name: "Preview replace" });
  const apply = page.getByRole("button", { name: "Apply reviewed replace" });
  const earlier = await holdFirstReplacePreview(page);
  try {
    await replacement.fill("obsoleteReplacement");
    await preview.click();
    await earlier.arrived;
    await replacement.fill("freshReplacement");
    await preview.click();
    await expect(apply).toBeEnabled();
    const discarded = page.waitForRequest((candidate) => {
      if (new URL(candidate.url()).pathname !== "/api/diagnostics/client") return false;
      const body = candidate.postDataJSON() as {
        readonly stage?: string;
        readonly navigationOutcome?: string;
      };
      return body.stage === "editor replace preview" && body.navigationOutcome === "stale";
    });
    earlier.release();
    await discarded;
    await apply.click();
    await expect(page.getByText("2 files applied.")).toBeVisible();
    expect(readFileSync(join(root, "src", "replace-target.ts"), "utf8")).toBe(
      'export const replaceTarget = "freshReplacement";\n',
    );
  } finally {
    await earlier.dispose();
  }
});

test("refuses a reviewed insertion after a live buffer edit", async ({ page, request }) => {
  const root = createWorkspace("replace-insertion-base");
  await ensureProject(request, root);
  const target = "src/replace-target.ts";
  const diskText = readFileSync(join(root, target), "utf8");
  await seedWindows(page, [
    {
      id: "editor-2090-insertion-base",
      type: "editor",
      x: 24,
      y: 24,
      w: 760,
      h: 620,
      z: 10,
      cfg: { root, file: target, openFiles: [target] },
      max: false,
    },
  ]);
  await page.goto("/");
  const workspace = await openEditorWorkspace(page);
  const search = await openSearchPanel(page);
  await page.getByRole("button", { name: "Regex", exact: true }).click();
  await search.fill("z*");
  await page.getByLabel("Include glob").fill(target);
  await page.getByLabel("Replacement").fill("reviewedInsertionMarker");
  await page.getByRole("button", { name: "Preview replace" }).click();
  const apply = page.getByRole("button", { name: "Apply reviewed replace" });
  await expect(apply).toBeEnabled();

  const edited = "const typedAfterReview = true;\n" + diskText;
  await replaceEditorBuffer(page, firstPane(workspace), edited, root);
  // Typing brings the Editor above Search. Bring the same review to the front before applying.
  await openSearchPanel(page);
  await expect(apply).toBeEnabled();
  await apply.click();

  await expect(
    page.getByText(/review and save any unsaved changes, then preview again/iu),
  ).toBeVisible();
  await expect(
    workspace.locator(".view-line").filter({ hasText: "typedAfterReview" }),
  ).toBeVisible();
  await expect(
    workspace.locator(".view-line").filter({ hasText: "reviewedInsertionMarker" }),
  ).toHaveCount(0);
  expect(readFileSync(join(root, target), "utf8")).toBe(diskText);
});

test("reviewed insertions preserve CRLF in open and closed files", async ({ page, request }) => {
  const root = createWorkspace("replace-crlf");
  const openFile = "src/open-crlf.ts";
  const closedFile = "src/closed-crlf.ts";
  const original = "ab\r\nbc\r\n";
  const reviewed = "|a|b|\r\n|b|c|\r\n|";
  writeFileSync(join(root, openFile), original, "utf8");
  writeFileSync(join(root, closedFile), original, "utf8");
  await ensureProject(request, root);
  await seedWindows(page, [
    {
      id: "editor-2090-insertion-crlf",
      type: "editor",
      x: 24,
      y: 24,
      w: 760,
      h: 620,
      z: 10,
      cfg: { root, file: openFile, openFiles: [openFile] },
      max: false,
    },
  ]);
  await page.goto("/");
  const workspace = await openEditorWorkspace(page);
  const search = await openSearchPanel(page);
  await page.getByRole("button", { name: "Regex", exact: true }).click();
  await search.fill("z*");
  await page.getByLabel("Include glob").fill("src/*-crlf.ts");
  await page.getByLabel("Replacement").fill("|");
  await page.getByRole("button", { name: "Preview replace" }).click();
  await expect(page.getByText("14 replacements across 2 files.")).toBeVisible();

  await page.getByRole("button", { name: "Apply reviewed replace" }).click();

  await expect(page.getByText("2 files applied.")).toBeVisible();
  expect(readFileSync(join(root, closedFile), "utf8")).toBe(reviewed);
  expect(readFileSync(join(root, openFile), "utf8")).toBe(original);
  await firstPane(workspace).getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => readFileSync(join(root, openFile), "utf8")).toBe(reviewed);
});

test("the retired header file search and its shortcut cannot query workspace files", async ({
  page,
  request,
}) => {
  const root = createWorkspace("retired-header-search");
  await ensureProject(request, root);
  await seedWindows(page, []);
  const queries: string[] = [];
  page.on("request", (request) => {
    if (/\/api\/(?:files\/search|editor\/workspace-(?:search|symbols))/u.test(request.url()))
      queries.push(request.url());
  });
  await page.goto("/");
  await waitForShell(page);
  await expect(page.getByRole("button", { name: "Open quick access" })).toHaveCount(0);
  await page.keyboard.press(`${SHELL_CHORD_MODIFIER}+KeyP`);
  await expect(page.getByRole("dialog", { name: "Quick access" })).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: /workspace file or symbol query/i })).toHaveCount(
    0,
  );
  expect(queries).toEqual([]);
});

test("editor-scoped commands run through the workspace command palette", async ({
  page,
  request,
}) => {
  const root = createWorkspace("workspace-commands-editor");
  await ensureProject(request, root);
  const pageErrors = collectPageErrors(page);
  await seedWindows(page, [
    {
      id: "editor-2090-commands",
      type: "editor",
      x: 24,
      y: 24,
      w: 760,
      h: 620,
      z: 10,
      // Splitting moves the active file into a new pane, so at least two open tabs are required —
      // a single-tab pane has nothing left to leave behind and the split is a documented no-op
      // (`splitPane` in `editor-layout.ts`).
      cfg: {
        root,
        file: "src/search-target.ts",
        openFiles: ["src/search-target.ts", "src/quick.ts"],
      },
      max: false,
    },
  ]);
  await page.goto("/");
  const workspace = await openEditorWorkspace(page);
  expect(await paneCount(workspace)).toBe(1);
  const quickInput = await openWorkspaceCommands(page);
  await quickInput.fill(">");
  await expect(
    page.getByRole("option").filter({ hasText: "Toggle light / dark theme" }).first(),
  ).toBeVisible();
  const splitOption = page.getByRole("option").filter({ hasText: "Split Editor Right" }).first();
  await expect(splitOption).toBeVisible();
  await splitOption.click();
  await expect(workspace.locator(EDITOR_SELECTORS.pane)).toHaveCount(2);
  expect(pageErrors).toEqual([]);
});
