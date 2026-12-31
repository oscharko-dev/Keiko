import { editorM11PairingFragment } from "./support/editor-m11-app-session.js";
import { workspaceStorageArgs } from "./support/workspace-storage.js";
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EDITOR_M7_SCHEMA_VERSION,
  EDITOR_M7_SETTING_REGISTRY,
} from "@oscharko-dev/keiko-contracts/runtime/editor-m7";
import { isMemoriaVivaOffered } from "@oscharko-dev/keiko-contracts/bff-wire";
import { resolveEditorM11Settings } from "@oscharko-dev/keiko-contracts/runtime/editor-m11-settings";
import { allControlsTabKey } from "./support/keyboard-navigation.js";
import { allowMemory } from "./support/memory-enablement.js";
import { expectViewportModal } from "./support/modal.js";
import { clickWindowChromeButton } from "./support/window-chrome.js";
import { enterEmptyEditorBuffer, replaceEditorBuffer } from "./support/editor-chord.js";
import { isBenignWebKitResizeObserverDelivery } from "./support/editorWorkspace.js";
import { isBenignMonacoCancellation } from "./support/monaco-cancellation.js";

const CHAT_MODEL_ID = "e2e-chat-model";
const MUTATION_HEADERS = { "X-Keiko-CSRF": "1" };
const tempProjects: string[] = [];

interface ChatResponse {
  readonly chat: {
    readonly id: string;
    readonly title: string;
  };
}

function collectPageErrors(page: Page): () => void {
  const errors: string[] = [];
  const browserName = page.context().browser()?.browserType().name();
  page.on("pageerror", (error) => {
    // Monaco can surface a benign cancellation as an unhandled page error when an inline-completion
    // request is superseded while the smoke test continues. Keep the guard strict for all real app
    // errors, but do not fail the release smoke on that editor-internal cancellation noise.
    if (
      isBenignMonacoCancellation(error) ||
      isBenignWebKitResizeObserverDelivery(browserName, error)
    ) {
      return;
    }
    errors.push(error.message);
  });
  return () => {
    expect(errors).toEqual([]);
  };
}

function createProjectFixture(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-e2e-project-")));
  tempProjects.push(root);
  mkdirSync(join(root, "docs"), { recursive: true });
  mkdirSync(join(root, "packages", "keiko-cli", "src"), { recursive: true });
  writeFileSync(join(root, "README.md"), "# Keiko E2E fixture\n", "utf8");
  writeFileSync(
    join(root, "packages", "keiko-cli", "src", "run.ts"),
    "export const e2eFixture = true;\n",
    "utf8",
  );
  for (let index = 0; index < 17; index += 1) {
    const sourceIndex = String(index);
    writeFileSync(
      join(root, "docs", `source-${sourceIndex}.md`),
      `# Grounding source ${sourceIndex}\n`,
      "utf8",
    );
  }
  return root;
}

function fileScopes(projectPath: string, count: number): readonly Record<string, unknown>[] {
  return Array.from({ length: count }, (_unused, index) => ({
    kind: "files",
    root: projectPath,
    relativePaths: [`docs/source-${String(index)}.md`],
    connectedAtMs: Date.now() + index,
  }));
}

// Tab names carry a file path; `.` and `/` must not act as regex metacharacters when matching one.
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);
}

async function ensureProject(request: APIRequestContext, projectPath: string): Promise<void> {
  const response = await request.post("/api/projects", {
    headers: MUTATION_HEADERS,
    data: { path: projectPath, name: "Keiko E2E" },
  });
  if (!response.ok()) {
    throw new Error(
      `Project setup failed (${String(response.status())}): ${await response.text()}`,
    );
  }
}

async function createGroundedChat(request: APIRequestContext): Promise<ChatResponse["chat"]> {
  const projectPath = createProjectFixture();
  await ensureProject(request, projectPath);
  const create = await request.post("/api/chats", {
    headers: MUTATION_HEADERS,
    data: {
      projectPath,
      title: "E2E grounded chat",
      selectedModel: CHAT_MODEL_ID,
    },
  });
  expect(create.status()).toBe(201);
  const created = (await create.json()) as ChatResponse;

  const atLimit = await request.patch(`/api/chats?id=${encodeURIComponent(created.chat.id)}`, {
    headers: MUTATION_HEADERS,
    data: { connectedScopes: fileScopes(projectPath, 16) },
  });
  if (!atLimit.ok()) {
    throw new Error(
      `16-source setup failed (${String(atLimit.status())}): ${await atLimit.text()}`,
    );
  }

  const overLimit = await request.patch(`/api/chats?id=${encodeURIComponent(created.chat.id)}`, {
    headers: MUTATION_HEADERS,
    data: { connectedScopes: fileScopes(projectPath, 17) },
  });
  expect(overLimit.status()).toBe(400);

  const finalScope = await request.patch(`/api/chats?id=${encodeURIComponent(created.chat.id)}`, {
    headers: MUTATION_HEADERS,
    data: { connectedScopes: fileScopes(projectPath, 1) },
  });
  if (!finalScope.ok()) {
    throw new Error(
      `Final source setup failed (${String(finalScope.status())}): ${await finalScope.text()}`,
    );
  }

  return created.chat;
}

test.afterEach(() => {
  for (const root of tempProjects.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

// The suite's browser is paired; this journey starts from a browser Keiko has never seen.
test("connects through the native handoff in one click without a code dialog @smoke", async ({
  browser,
  baseURL,
}) => {
  if (baseURL === undefined) throw new Error("Missing browser base URL.");
  const context = await browser.newContext({
    baseURL,
    storageState: { cookies: [], origins: [] },
    serviceWorkers: "block",
  });
  const page = await context.newPage();
  let opened: Page | undefined;
  await page.route("**/api/coding-workbench/app-session/open-browser", async (route) => {
    expect(route.request().postDataJSON()).toEqual({ origin: new URL(page.url()).origin });
    // The OS opener is the only seam: proof is delivered to a second browser tab, never the POST.
    opened = await context.newPage();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ state: "opened" }),
    });
    await opened.goto(
      `${new URL(page.url()).origin}/${editorM11PairingFragment("browser-open-smoke")}`,
    );
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Connect browser", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Connect this browser" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Connecting…", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Connect browser", exact: true })).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const response = await fetch("/api/coding-workbench/app-session/browser", {
          cache: "no-store",
        });
        const result: unknown = await response.json();
        return result;
      }),
    )
    .toMatchObject({ state: "active" });
  await opened?.close();
  await context.close();
});

test("starts without replaying an unowned former chat window @smoke", async ({ page }) => {
  // Deliberately legacy/unowned: this regression must not use the scoped fixture adapter.
  await page.addInitScript(() => {
    localStorage.setItem(
      "keiko.workspace.v4",
      JSON.stringify([
        {
          id: "former-chat-window",
          type: "chat",
          x: 32,
          y: 32,
          w: 700,
          h: 500,
          z: 1,
          cfg: { chatId: "00000000-0000-4000-8000-000000000111" },
          max: false,
        },
      ]),
    );
  });
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Start a new chat", exact: true })).toBeVisible();
  await expect(page.locator('[data-window-id="former-chat-window"]')).toHaveCount(0);
  await expect(page.getByText("Chat not found", { exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem("keiko.workspace.v4"))).toContain(
    "former-chat-window",
  );
});

test("keeps the empty workspace's keyboard focus ring inside its clip on a narrow, tall window @smoke", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 900 });
  await page.goto("/");
  const action = page.getByRole("button", { name: "Start a new chat", exact: true });
  await expect(action).toBeVisible();
  await focusByKeyboard(page, action);
  const geometry = await action.evaluate((button) => {
    const style = getComputedStyle(button);
    const reach = Number.parseFloat(style.outlineWidth) + Number.parseFloat(style.outlineOffset);
    const box = button.getBoundingClientRect();
    let clip: Element | null = button.parentElement;
    while (clip !== null && getComputedStyle(clip).overflowX === "visible") {
      clip = clip.parentElement;
    }
    const bounds = (clip ?? document.documentElement).getBoundingClientRect();
    return {
      focusVisible: button.matches(":focus-visible"),
      outlineStyle: style.outlineStyle,
      ring: {
        left: box.left - reach,
        right: box.right + reach,
        top: box.top - reach,
        bottom: box.bottom + reach,
      },
      clip: { left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom },
    };
  });
  expect(geometry.focusVisible).toBe(true);
  expect(geometry.outlineStyle).toBe("solid");
  expect(geometry.ring.left).toBeGreaterThanOrEqual(geometry.clip.left);
  expect(geometry.ring.right).toBeLessThanOrEqual(geometry.clip.right);
  expect(geometry.ring.top).toBeGreaterThanOrEqual(geometry.clip.top);
  expect(geometry.ring.bottom).toBeLessThanOrEqual(geometry.clip.bottom);
});

async function focusByKeyboard(page: Page, target: Locator): Promise<void> {
  const tab = await allControlsTabKey(page);
  for (let step = 0; step < 40; step += 1) {
    await page.keyboard.press(tab);
    if (await target.evaluate((element) => element === document.activeElement)) return;
  }
  throw new Error("keyboard focus never reached the target within 40 Tab presses");
}

test("restores the saved chat and its content after reloading @smoke", async ({
  page,
  request,
}) => {
  const projectPath = createProjectFixture();
  await ensureProject(request, projectPath);
  const created = await request.post("/api/chats", {
    headers: MUTATION_HEADERS,
    data: { projectPath, title: "Restored conversation", selectedModel: CHAT_MODEL_ID },
  });
  expect(created.status()).toBe(201);
  const { chat } = (await created.json()) as ChatResponse;
  const content = "This conversation survives reopening the workspace.";
  const message = await request.post("/api/chats/messages", {
    headers: MUTATION_HEADERS,
    data: { chatId: chat.id, projectPath, role: "user", content, timestamp: Date.now() },
  });
  expect(message.status()).toBe(201);
  const storageKey = await seedChatWindow(page, chat, true);
  await page.goto("/");
  await expect(page.getByText(content, { exact: true })).toBeVisible();
  const restored = page.locator('[data-window-id="e2e-chat-window"]');
  await expect(restored).toHaveAttribute("data-max", "false");
  await clickWindowChromeButton(restored, "Full screen Chat window");
  await expect(restored).toHaveAttribute("data-max", "true");
  // A real UI mutation must reach native storage before reload; the initial fixture is not proof.
  await expect
    .poll(() =>
      page.evaluate((key) => {
        const windows = JSON.parse(localStorage.getItem(key) ?? "[]") as {
          readonly id: string;
          readonly max: boolean;
        }[];
        return windows.find((window) => window.id === "e2e-chat-window")?.max;
      }, storageKey),
    )
    .toBe(true);
  await page.reload();
  await expect(restored).toBeVisible();
  await expect(restored).toHaveAttribute("data-max", "true");
  await expect(page.getByText(content, { exact: true })).toBeVisible();
  await expect(page.getByText("Chat not found", { exact: true })).toHaveCount(0);
  const saved = await request.get(
    `/api/chats/messages?chatId=${encodeURIComponent(chat.id)}&projectPath=${encodeURIComponent(projectPath)}`,
  );
  expect(saved.status()).toBe(200);
  expect(await saved.json()).toMatchObject({ messages: [expect.objectContaining({ content })] });
});

async function seedChatWindow(
  page: Page,
  chat: ChatResponse["chat"],
  seedOnce = false,
): Promise<string> {
  const fixture = await workspaceStorageArgs(page, {
    chatId: chat.id,
    title: chat.title,
    seedOnce,
  });
  await page.addInitScript(({ argument: { chatId, title, seedOnce }, storageKeys }) => {
    const seededKey = `${storageKeys.workspace}:e2e-chat-window:seeded`;
    if (seedOnce && window.sessionStorage.getItem(seededKey) === "true") return;
    window.localStorage.setItem(
      storageKeys.workspace,
      JSON.stringify([
        {
          id: "e2e-chat-window",
          type: "chat",
          x: 96,
          y: 72,
          w: 760,
          h: 620,
          z: 10,
          cfg: { chatId, title },
          max: false,
        },
      ]),
    );
    window.localStorage.removeItem(storageKeys.connections);
    if (seedOnce) window.sessionStorage.setItem(seededKey, "true");
  }, fixture);
  return fixture.storageKeys.workspace;
}

async function seedFilesWindow(page: Page, projectPath: string): Promise<void> {
  await page.addInitScript(
    ({ argument: root, storageKeys }) => {
      window.localStorage.setItem(
        storageKeys.workspace,
        JSON.stringify([
          {
            id: "e2e-files-window",
            type: "files",
            x: 96,
            y: 72,
            w: 620,
            h: 640,
            z: 10,
            cfg: { root },
            max: false,
          },
        ]),
      );
      window.localStorage.removeItem(storageKeys.connections);
    },
    await workspaceStorageArgs(page, projectPath),
  );
}

async function seedModalProofWindow(
  page: Page,
  windowEntry: { readonly id: string; readonly type: "governedGit" | "settings" },
): Promise<void> {
  await page.addInitScript(
    ({ argument: entry, storageKeys }) => {
      window.localStorage.setItem(
        storageKeys.workspace,
        JSON.stringify([
          {
            id: entry.id,
            type: entry.type,
            x: 36,
            y: 36,
            w: 720,
            h: 640,
            z: 10,
            cfg: {},
            max: false,
          },
        ]),
      );
      window.localStorage.removeItem(storageKeys.connections);
    },
    await workspaceStorageArgs(page, windowEntry),
  );
}

async function expectFilesNavigationLayout(
  filesWindow: ReturnType<Page["getByRole"]>,
): Promise<void> {
  // The lazy widget can expose its buttons before its navigation stylesheet is applied.
  // Require its real layout before a pointer action, as well as retaining row actionability.
  const controls = filesWindow
    .getByRole("button", { name: "Open parent folder", exact: true })
    .locator("..");
  await expect(controls).toHaveCSS("display", "flex");
}

async function openTreePath(
  filesWindow: ReturnType<Page["getByRole"]>,
  path: string,
): Promise<void> {
  await expectFilesNavigationLayout(filesWindow);
  const row = filesWindow.locator(`[role="treeitem"].tr-row[data-path="${path}"]`);
  await expect(row).toBeVisible();
  await row.click();
}

// Delegates to the shared, fail-closed implementation: it focuses Monaco's actual input surface,
// invokes a real engine-appropriate Monaco select-all command, and verifies the complete
// model-backed hot-exit payload instead of letting a silent no-op corrupt the buffer.
async function replaceMonacoText(
  page: Page,
  editorWindow: ReturnType<Page["getByRole"]>,
  text: string,
  workspaceRoot: string,
): Promise<void> {
  await replaceEditorBuffer(page, editorWindow, text, workspaceRoot);
}

async function enterInitialMonacoText(
  page: Page,
  editorWindow: ReturnType<Page["getByRole"]>,
  text: string,
  workspaceRoot: string,
  browserName: string,
): Promise<void> {
  if (browserName === "firefox") {
    await enterEmptyEditorBuffer(page, editorWindow, text, workspaceRoot);
    return;
  }
  await replaceMonacoText(page, editorWindow, text, workspaceRoot);
}

async function stubInlineCompletionRoutes(page: Page): Promise<{
  readonly inlineRequests: unknown[];
  readonly telemetryReports: unknown[];
}> {
  const inlineRequests: unknown[] = [];
  const telemetryReports: unknown[] = [];
  await page.route("**/api/editor/inline-completion", async (route) => {
    inlineRequests.push(route.request().postDataJSON());
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        schemaVersion: "1",
        items: [{ insertText: "urn 42;" }],
        provenance: {
          sources: ["model-assisted"],
          modelMode: "as-you-type",
          modelId: "e2e-inline-fim",
          latencyClass: "fast",
          gatewayPolicyVersion: "editor-inline-completion/1",
          promptHash: "a".repeat(64),
        },
      }),
    });
  });
  await page.route("**/api/editor/inline-completion/telemetry", async (route) => {
    telemetryReports.push(route.request().postDataJSON());
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true }),
    });
  });
  return { inlineRequests, telemetryReports };
}

async function openSmokeEditor(
  page: Page,
  request: APIRequestContext,
  projectPath: string,
  relativePath: string,
): Promise<ReturnType<Page["getByRole"]>> {
  await ensureProject(request, projectPath);
  await seedFilesWindow(page, projectPath);
  await page.goto("/");
  const filesWindow = page.getByRole("region", { name: /^Files/u });
  await openTreePath(filesWindow, "packages");
  await openTreePath(filesWindow, "packages/keiko-cli");
  await openTreePath(filesWindow, "packages/keiko-cli/src");
  await openTreePath(filesWindow, relativePath);
  await page
    .getByTestId("file-preview-viewer")
    .getByRole("button", { name: "Open in editor" })
    .click();
  const editorWindow = page.getByRole("region", {
    name: /Editor.*packages\/keiko-cli\/src\/run\.ts/u,
  });
  await expect(editorWindow.locator(".monaco-editor")).toBeVisible();
  // Creating the selected project is the local human's trust act. The Editor must not ask for
  // duplicate workspace trust after that folder has already been accepted.
  await expect(
    editorWindow.getByRole("alertdialog", { name: "Trust this workspace?" }),
  ).toHaveCount(0);
  await clickWindowChromeButton(filesWindow, "Close Files window");
  await expect(filesWindow).toBeHidden();
  return editorWindow;
}

function gitActionSheetRequest(projectId: string): Record<string, unknown> {
  return {
    schemaVersion: "1",
    projectId,
    resolvedInputs: {
      kind: "commit",
      messageByteLength: 24,
      stagedPathCount: 2,
      allowEmptyCommit: false,
    },
    worktreeSnapshot: {
      headDetached: false,
      currentBranchName: "feature/x",
      stagedFileCount: 2,
      unstagedFileCount: 0,
      untrackedFileCount: 0,
      hasUpstream: true,
      aheadCount: 0,
      behindCount: 0,
      existingLocalBranchNames: ["feature/x", "main"],
      remoteAliases: ["origin"],
    },
  };
}

test("app start exposes the workspace shell and health endpoint @smoke", async ({
  page,
  request,
}) => {
  const assertNoPageErrors = collectPageErrors(page);

  const health = await request.get("/api/health");
  expect(health.ok()).toBe(true);
  await expect(health.json()).resolves.toMatchObject({ status: "ok" });

  await page.goto("/");
  await expect(
    page.getByRole("navigation", { name: "Primary workspace navigation" }),
  ).toBeVisible();
  // Repository context belongs to each window since the per-window repository selector: the header
  // carries no global workspace context control, so no window inherits another window's context.
  await expect(page.getByRole("button", { name: /workspace context/i })).toHaveCount(0);
  await expect(page.getByText("Keiko").first()).toBeVisible();
  await expect(page.locator(".header .hd-tool-cta")).toHaveCount(0);
  await expect(page.getByLabel(/Keiko version/u)).toBeVisible();

  assertNoPageErrors();
});

test("coding workbench opens its per-window repository selector @smoke", async ({ page }) => {
  // PR #3625 review: the header's global "workspace context" control is gone (absence pinned
  // above); repository context now lives in each window's own CodingWorkbenchRepositorySelector.
  // An absence assertion alone would still pass if that replacement's chunk failed to load or its
  // trigger went inert, so this interactively opens the real control on the real app path.
  const assertNoPageErrors = collectPageErrors(page);
  // One deterministic catalog entry is enough for the trigger to open a real, populated listbox
  // without depending on the network or a real registered repository.
  await page.route("**/api/projects**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        projects: [
          {
            path: "/e2e/fixture-repo",
            name: "fixture-repo",
            favorite: false,
            createdAt: 1,
            lastOpenedAt: 1,
            available: true,
            workspaceAvailable: true,
          },
        ],
      }),
    }),
  );

  await page.goto("/");
  await page.getByRole("button", { name: "Coding Workbench", exact: true }).click();
  const workbenchWindow = page.getByRole("region", { name: "Coding Workbench", exact: true });
  await expect(workbenchWindow).toBeVisible();

  // The fresh window has no bound task workspace yet, so it shows the setup form and this is the
  // "setup" placement of the selector (CodingWorkbenchRepositorySelector, KeikoSelect underneath).
  const repositorySelector = workbenchWindow.getByRole("combobox", {
    name: "Choose coding repository",
  });
  await expect(repositorySelector).toBeVisible();
  await expect(repositorySelector).toBeEnabled();
  await repositorySelector.click();

  // KeikoSelect portals its popup to the document body, so the listbox and its options are
  // located from `page`, not scoped under `workbenchWindow`.
  const menu = page.getByRole("listbox", { name: "Choose coding repository" });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("option", { name: "fixture-repo" })).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();

  assertNoPageErrors();
});

test("governed Git action-sheet endpoint is wired, CSRF-protected, and returns the contract shape @smoke", async ({
  request,
}) => {
  // Issue #473: the action-sheet BFF is read-only/computational. Against the packaged app it must
  // return a well-formed, content-free GitDeliveryActionSheet that reaches trusted default policy
  // evaluation and fail-closes when provider state is unavailable — never a 500 or raw output.
  const projectId = createProjectFixture();
  await ensureProject(request, projectId);
  const body = gitActionSheetRequest(projectId);

  const ok = await request.post("/api/git-delivery/action-sheet", {
    headers: MUTATION_HEADERS,
    data: body,
  });
  expect(ok.status()).toBe(200);
  const sheet = (await ok.json()) as {
    schemaVersion: string;
    state: string;
    preview: { actionKind: string };
    approval: { necessity: string };
    policyExplanation: { decision: string };
    recovery: unknown[];
    blocked?: { cause: string };
  };
  expect(sheet.schemaVersion).toBe("1");
  expect(["ready-to-execute", "waiting-for-approval", "blocked"]).toContain(sheet.state);
  expect(sheet.preview.actionKind).toBe("commit");
  expect(typeof sheet.approval.necessity).toBe("string");
  expect(typeof sheet.policyExplanation.decision).toBe("string");
  expect(Array.isArray(sheet.recovery)).toBe(true);
  // The fixture is not a Git repository, so trusted branch-protection state is unavailable and the
  // governed preflight must fail closed without accepting browser-supplied provider facts.
  expect(sheet.state).toBe("blocked");
  expect(sheet.blocked?.cause).toBe("provider-not-ready");
  // Content-free guarantee: no raw repo paths or command output leaked into the response.
  expect(JSON.stringify(sheet)).not.toContain("/Users/");

  // CSRF is enforced centrally for the mutating verb: the same POST without the header is rejected.
  const noCsrf = await request.post("/api/git-delivery/action-sheet", { data: body });
  expect(noCsrf.status()).toBe(403);
});

test("window-owned repository confirm preserves viewport modality @smoke", async ({ page }) => {
  await page.route("**/api/projects**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ projects: [] }),
    }),
  );
  await seedModalProofWindow(page, { id: "e2e-modal-git", type: "governedGit" });
  await page.goto("/");

  const gitWindow = page.locator('[data-window-id="e2e-modal-git"]');
  await expect(gitWindow).toBeVisible();
  await gitWindow.getByRole("button", { name: "Clone from URL" }).click();
  const repositoryDialog = page.getByRole("dialog", { name: "Add repository" });
  await expectViewportModal(page, repositoryDialog);
  await repositoryDialog.getByRole("button", { name: "Close" }).click();
});

test("window-owned AI confirm preserves viewport modality @smoke", async ({ page }) => {
  await page.route("**/api/editor/settings**", (route) => {
    const requestUrl = new URL(route.request().url());
    if (requestUrl.pathname !== "/api/editor/settings" || route.request().method() !== "GET") {
      return route.continue();
    }
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        schemaVersion: EDITOR_M7_SCHEMA_VERSION,
        storeState: "ready",
        userRevision: 1,
        workspaceRevision: 1,
        revision: 1_000_000,
        etag: '"modal-proof"',
        definitions: EDITOR_M7_SETTING_REGISTRY,
        settings: resolveEditorM11Settings({
          user: { scope: "user", values: {} },
          workspace: { scope: "workspace", values: {} },
        }),
        eventSequence: 1,
      }),
    });
  });
  await seedModalProofWindow(page, { id: "e2e-modal-settings", type: "settings" });
  await page.goto("/");

  const settingsWindow = page.locator('[data-window-id="e2e-modal-settings"]');
  await expect(settingsWindow).toBeVisible();
  await settingsWindow.getByRole("button", { name: "Editor" }).click();
  await settingsWindow.getByRole("checkbox", { name: "Inline AI completion" }).click();
  const aiDialog = page.getByRole("alertdialog", { name: "Confirm AI-assist activation" });
  await expectViewportModal(page, aiDialog);
  await aiDialog.getByRole("button", { name: "Cancel" }).click();
});

for (const surface of ["directory", "git"] as const) {
  test(`files pointer navigation survives a background ${surface} read @smoke`, async ({
    page,
    request,
  }) => {
    const projectPath = createProjectFixture();
    await ensureProject(request, projectPath);
    await seedFilesWindow(page, projectPath);
    let held = false;
    let armed = surface === "git";
    let release: (() => Promise<void>) | undefined;
    const pattern = surface === "git" ? "**/api/git/status**" : "**/api/files/tree**";
    await page.route(pattern, async (route) => {
      if (!armed || held) return route.continue();
      held = true;
      const response = await route.fetch();
      release = (): Promise<void> => route.fulfill({ response });
    });
    await page.goto("/");
    const filesWindow = page.getByRole("region", { name: /^Files/u });
    const row = filesWindow.locator('[role="treeitem"].tr-row[data-path="packages"]');
    await expect(row).toBeVisible();
    if (surface === "directory") {
      armed = true;
      await filesWindow.getByRole("button", { name: "Refresh folder", exact: true }).click();
    }
    await expect.poll(() => release !== undefined).toBe(true);
    const completeRead = release;
    if (completeRead === undefined) throw new Error("The background read must be held");
    await expectFilesNavigationLayout(filesWindow);
    await row.hover();
    const bounds = await row.boundingBox();
    if (bounds === null) throw new Error("The retained folder row must remain visible");
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    await page.mouse.down();
    await completeRead();
    if (surface === "directory") {
      await expect(filesWindow.getByRole("tree")).toHaveAttribute("aria-busy", "false");
    } else {
      await expect(filesWindow.getByText("Git status loading", { exact: true })).toBeHidden();
    }
    await page.mouse.up();
    await expect(filesWindow.getByRole("textbox", { name: "Current folder path" })).toHaveValue(
      join(projectPath, "packages"),
    );
  });
}

test("files editor opens, edits, saves, conflicts, reloads, and closes @smoke", async ({
  page,
  request,
}) => {
  const projectPath = createProjectFixture();
  const relativePath = "packages/keiko-cli/src/run.ts";
  const absolutePath = join(projectPath, relativePath);
  writeFileSync(absolutePath, "", "utf8");
  const assertNoPageErrors = collectPageErrors(page);
  const editorWindow = await openSmokeEditor(page, request, projectPath, relativePath);

  // Issue #1205: dirty/saved/conflict state is communicated by the unified status bar's save field.
  const saveField = editorWindow.locator('[data-field="save"]');
  const savedText = "export const e2eFixture = 'saved in browser smoke';\n";
  await replaceMonacoText(page, editorWindow, savedText, projectPath);
  await expect(saveField).toHaveText("Unsaved");
  await editorWindow.getByRole("button", { name: "Save" }).click();
  await expect
    .poll(() => readFileSync(absolutePath, "utf8").replace(/\r\n/gu, "\n"))
    .toBe(savedText);
  await expect(saveField).toHaveText("Saved");
  await expect(editorWindow.getByTestId("editor-local-history-protection")).toHaveCount(0);

  const conflictDraft = "export const e2eFixture = 'conflicting browser draft';\n";
  await replaceMonacoText(page, editorWindow, conflictDraft, projectPath);
  writeFileSync(absolutePath, "export const e2eFixture = 'external edit';\n", "utf8");
  await editorWindow.getByRole("button", { name: "Save" }).click();
  await expect(editorWindow.getByRole("alert")).toContainText("Save conflict");
  await expect(saveField).toHaveText("Conflict");

  // Issue #1376 (D1/AC1): reloading from disk over the dirty conflict buffer routes through an
  // explicit discard confirmation before the disk content replaces the unsaved edits.
  await editorWindow.getByRole("button", { name: "Reload", exact: true }).click();
  const reloadDialog = page.getByRole("dialog", { name: "Discard unsaved changes?" });
  await expectViewportModal(page, reloadDialog);
  await reloadDialog.getByRole("button", { name: "Discard and reload" }).click();
  await expect(saveField).toHaveText("Saved");
  await expect(editorWindow.getByText("external edit")).toBeVisible();

  // Issue #1376 (AC1/D4): a dirty tab close is gated by the in-app dialog (no native confirm), and
  // Cancel preserves the buffer.
  await replaceMonacoText(
    page,
    editorWindow,
    "export const e2eFixture = 'dirty again';\n",
    projectPath,
  );
  // 0.3.0 audit: the tab strip now satisfies `aria-required-children`, so the close affordance is a
  // decorative span inside the tab rather than an owned button of the tablist. The keyboard path is
  // the accessible one (WAI-ARIA APG deletable tabs: Delete, or Backspace on Mac keyboards), so the
  // test drives that instead of the pointer decoration — it exercises the same close handler and
  // additionally proves the affordance a screen-reader user actually has still reaches the gate.
  await editorWindow
    .getByRole("tab", { name: new RegExp(escapeRegExp(relativePath), "u") })
    .click();
  await page.keyboard.press("Delete");
  const dirtyDialog = page.getByRole("dialog", { name: "Unsaved editor changes" });
  await expectViewportModal(page, dirtyDialog);
  await dirtyDialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dirtyDialog).toBeHidden();
  await expect(saveField).toHaveText("Unsaved");

  await clickWindowChromeButton(editorWindow, "Close Editor window");
  await expect(editorWindow).toBeHidden();
  assertNoPageErrors();
});

async function expectRootRelativeTreeIds(
  filesWindow: ReturnType<Page["getByRole"]>,
): Promise<void> {
  const identifiers = await filesWindow
    .locator('[role="treeitem"].tr-row')
    .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-path") ?? ""));
  expect(identifiers.length).toBeGreaterThan(0);
  expect(
    identifiers.every(
      (id) =>
        id.length > 0 && !id.startsWith("/") && !/^[A-Za-z]:/u.test(id) && !id.includes(":\\"),
    ),
  ).toBe(true);
}

test("selected workspace keeps root-relative ids and internal navigation @smoke", async ({
  page,
  request,
}) => {
  // Each window owns its repository context since the per-window repository selector (PR #3625).
  // Files still supports in-root navigation and root-relative identifiers, but it does not expose a
  // second path picker that could appear to override the window's accepted root.
  const projectPath = createProjectFixture();
  // A window cfg restores presentation state; it cannot mint server-side workspace authority.
  // Register the fixture through the same project contract a real selected workspace uses.
  await ensureProject(request, projectPath);
  await seedFilesWindow(page, projectPath);
  const assertNoPageErrors = collectPageErrors(page);

  await page.goto("/");
  const filesWindow = page.getByRole("region", { name: /^Files/u });
  await expect(filesWindow).toBeVisible();
  const currentPath = filesWindow.getByRole("textbox", { name: "Current folder path" });
  await expect(currentPath).toHaveValue(projectPath);
  await expect(currentPath).toHaveAttribute("readonly", "");
  const up = filesWindow.getByRole("button", { name: "Open parent folder" });
  const returnToRoot = filesWindow.getByRole("button", { name: "Return to project folder" });
  await expect(up).toBeDisabled();
  await expect(returnToRoot).toBeDisabled();

  // Opening the project root works and a nested package folder navigates without failure (AC1/AC2).
  await openTreePath(filesWindow, "packages");
  await openTreePath(filesWindow, "packages/keiko-cli");
  await expect(
    filesWindow.locator('[role="treeitem"].tr-row[data-path="packages/keiko-cli/src"]'),
  ).toBeVisible();

  await expectRootRelativeTreeIds(filesWindow);
  await expect(currentPath).toHaveValue(join(projectPath, "packages", "keiko-cli"));
  await expect(up).toBeEnabled();
  await up.click();
  await expect(currentPath).toHaveValue(join(projectPath, "packages"));
  await expect(
    filesWindow.locator('[role="treeitem"].tr-row[data-path="packages/keiko-cli"]'),
  ).toBeVisible();
  await expectRootRelativeTreeIds(filesWindow);
  await returnToRoot.click();
  await expect(currentPath).toHaveValue(projectPath);
  await expect(
    filesWindow.locator('[role="treeitem"].tr-row[data-path="README.md"]'),
  ).toBeVisible();
  await expectRootRelativeTreeIds(filesWindow);
  await expect(up).toBeDisabled();
  await expect(returnToRoot).toBeDisabled();
  await expect(filesWindow.getByRole("textbox", { name: /Folder path/u })).toHaveCount(0);

  assertNoPageErrors();
});

test("editor presents the VS Code-feeling UX surface: status bar, tabs, cursor, command palette @smoke", async ({
  page,
  request,
  browserName,
}, testInfo) => {
  // Issue #1205: the browser interaction smoke for the VS Code-feeling UX — the unified status bar,
  // accessible tabs, live cursor reporting, and Monaco's native command palette — against the real
  // manual editor path (no mocks).
  const projectPath = createProjectFixture();
  const relativePath = "packages/keiko-cli/src/run.ts";
  writeFileSync(join(projectPath, relativePath), "", "utf8");
  const assertNoPageErrors = collectPageErrors(page);

  const editorWindow = await openSmokeEditor(page, request, projectPath, relativePath);

  // The unified status bar is the single status surface (Acceptance Criterion 3).
  const statusBar = editorWindow.getByTestId("editor-status-bar");
  await expect(statusBar).toBeVisible();
  await expect(statusBar.locator('[data-field="language"]')).toHaveText("TypeScript");
  await expect(statusBar.locator('[data-field="completions"]')).toHaveText("Completions on");

  // The document tab is an accessible tab driving the editor tabpanel.
  await expect(editorWindow.getByRole("tab", { name: /run\.ts/u })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(editorWindow.getByRole("tabpanel")).toBeVisible();

  // Typing updates the live cursor field; "const answer = 42;" is 18 chars → caret at column 19.
  await enterInitialMonacoText(page, editorWindow, "const answer = 42;", projectPath, browserName);
  await expect(statusBar.locator('[data-field="cursor"]')).toHaveText("Ln 1, Col 19");

  // Execute a built-in manual command and verify the duplicated text and live cursor.
  await editorWindow.locator(".monaco-editor").first().click();
  await page.keyboard.press("F1");
  const palette = page.locator(".quick-input-widget");
  await expect(palette).toBeVisible();
  await page.keyboard.type("Copy Line Down");
  await palette.getByRole("option", { name: /^Copy Line Down,/u }).click();
  await expect(palette).toBeHidden();
  await expect(editorWindow.locator(".view-lines .view-line")).toHaveText([
    "const answer = 42;",
    "const answer = 42;",
  ]);
  await expect(statusBar.locator('[data-field="cursor"]')).toHaveText("Ln 2, Col 19");

  await testInfo.attach("editor-vscode-ux", {
    body: await editorWindow.screenshot(),
    contentType: "image/png",
  });

  await clickWindowChromeButton(editorWindow, "Close Editor window");
  await expect(editorWindow).toBeHidden();
  assertNoPageErrors();
});

test("editor surfaces diagnostics and hover from the governed language service @smoke", async ({
  page,
  request,
  browserName,
}) => {
  // Issue #1201: the deterministic server language service drives Monaco markers (diagnostics) and the
  // hover widget (quick info) for a TS/JS buffer. This proves the end-to-end browser path: edit ->
  // governed BFF (/api/editor/language) -> Monaco surface, against the real app (no mocks). The first
  // analysis cold-starts the TypeScript language service (lib loading) under the dev bundler, so the
  // language-feature waits are given a generous budget beyond the global expect timeout.
  test.setTimeout(120_000);
  const projectPath = createProjectFixture();
  const relativePath = "packages/keiko-cli/src/run.ts";
  // Start from an empty buffer so the replaced content is exactly the analysed overlay.
  writeFileSync(join(projectPath, relativePath), "", "utf8");
  await ensureProject(request, projectPath);
  await seedFilesWindow(page, projectPath);
  const assertNoPageErrors = collectPageErrors(page);

  await page.goto("/");
  const filesWindow = page.getByRole("region", { name: /^Files/u });
  await expect(filesWindow).toBeVisible();
  await openTreePath(filesWindow, "packages");
  await openTreePath(filesWindow, "packages/keiko-cli");
  await openTreePath(filesWindow, "packages/keiko-cli/src");
  await openTreePath(filesWindow, relativePath);
  await page
    .getByTestId("file-preview-viewer")
    .getByRole("button", { name: "Open in editor" })
    .click();

  const editorWindow = page.getByRole("region", {
    name: /Editor.*packages\/keiko-cli\/src\/run\.ts/u,
  });
  await expect(editorWindow).toBeVisible();
  await clickWindowChromeButton(filesWindow, "Close Files window");
  await expect(editorWindow.locator(".monaco-editor")).toBeVisible();

  // A buffer with a deliberate type error on line 1 and a hoverable symbol used on line 2.
  await enterInitialMonacoText(
    page,
    editorWindow,
    "const greeting: string = 42;\ngreeting;",
    projectPath,
    browserName,
  );

  // Diagnostics: the type error must surface as a Monaco error squiggle (markers set by the bridge
  // after the governed BFF roundtrip + debounce).
  await expect
    .poll(() => editorWindow.locator(".squiggly-error").count(), { timeout: 60_000 })
    .toBeGreaterThan(0);

  // Hover: resting on the `greeting` identifier surfaces the governed quick-info widget. Monaco
  // renders the governed buffer without per-token spans, so hover by coordinate. Line 2 (`greeting;`)
  // has the identifier at column 0, so a small offset from the line start lands squarely on it.
  await page.mouse.move(0, 0);
  const usageLine = editorWindow.locator(".view-line", { hasText: "greeting;" });
  await expect(usageLine).toBeVisible();
  const box = await usageLine.boundingBox();
  expect(box).not.toBeNull();
  if (box !== null) {
    // A small fixed offset from the line start lands on `greeting` (column 0, ~8 monospaced chars);
    // a proportional offset would overshoot, since a Monaco view-line box can span the content width.
    const target = { x: box.x + 24, y: box.y + box.height / 2 };
    // Two moves so Monaco's hover controller registers a fresh mousemove over the identifier.
    await page.mouse.move(target.x - 6, target.y);
    await page.mouse.move(target.x, target.y);
  }
  // Two hover widgets exist (content + glyph-margin); the content/quick-info widget is first in DOM.
  const hover = page.locator(".monaco-hover").first();
  await expect(hover).toBeVisible({ timeout: 30_000 });
  await expect(hover).toContainText("greeting");

  await clickWindowChromeButton(editorWindow, "Close Editor window");
  await expect(editorWindow).toBeHidden();
  assertNoPageErrors();
});

test("editor inline ghost text renders and Tab accepts it @smoke", async ({
  page,
  request,
  browserName,
}) => {
  const projectPath = createProjectFixture();
  const relativePath = "packages/keiko-cli/src/run.ts";
  const absolutePath = join(projectPath, relativePath);
  writeFileSync(absolutePath, "", "utf8");
  const { inlineRequests, telemetryReports } = await stubInlineCompletionRoutes(page);
  const assertNoPageErrors = collectPageErrors(page);

  const editorWindow = await openSmokeEditor(page, request, projectPath, relativePath);
  if (browserName === "firefox") {
    // Trusted Gecko key events exercise Monaco's real auto-indent/auto-close behaviour. Type only
    // the characters a user supplies and verify the complete formatted model they produce.
    await enterEmptyEditorBuffer(
      page,
      editorWindow,
      "export function answer() {\nret",
      projectPath,
      "export function answer() {\n  ret\n}",
    );
  } else {
    await replaceMonacoText(page, editorWindow, "export function answer() {\n  ret", projectPath);
  }
  await expect.poll(() => inlineRequests.length).toBeGreaterThan(0);
  await expect(page.getByRole("alert").filter({ hasText: "urn 42;" }).first()).toBeVisible();

  await page.keyboard.press("Tab");
  await expect(editorWindow.getByText("return 42;")).toBeVisible();
  await expect
    .poll(() =>
      telemetryReports.some((report) => {
        const accepted = (report as { readonly accepted?: unknown }).accepted;
        return typeof accepted === "number" && accepted > 0;
      }),
    )
    .toBe(true);
  await editorWindow.getByRole("button", { name: "Save" }).click();
  await expect
    .poll(() => readFileSync(absolutePath, "utf8").replace(/\r\n/gu, "\n"))
    .toContain("return 42;");

  assertNoPageErrors();
});

test("chat window renders a bound Files grounding source and enforces the 16-source cap @smoke", async ({
  page,
  request,
}) => {
  const chat = await createGroundedChat(request);
  await seedChatWindow(page, chat);
  const assertNoPageErrors = collectPageErrors(page);

  const config = await request.get("/api/config");
  expect(config.ok()).toBe(true);
  await expect(config.json()).resolves.toMatchObject({
    effectiveGroundingLimits: { maxConnectedSources: 16 },
  });

  await page.goto("/");
  const chatWindow = page.getByRole("region", { name: "Chat — E2E grounded chat" });
  await expect(chatWindow).toBeVisible();
  const grounding = chatWindow.getByLabel("Grounding mode");
  await expect(grounding).toBeVisible();
  await expect(grounding).toContainText("Live Files context");
  await grounding.click();
  const liveFilesOption = page.getByRole("option", { name: "Live Files context" });
  await expect(liveFilesOption).toHaveAttribute("aria-selected", "true");
  await expect(chatWindow.getByRole("textbox", { name: "Chat message" })).toBeVisible();

  assertNoPageErrors();
});

test("memory and local-knowledge navigation surfaces load without client errors @smoke", async ({
  page,
}) => {
  const assertNoPageErrors = collectPageErrors(page);

  // The interface leads to memory only while it is allowed (owner decision, 2026-12-17) and while
  // the release offers MemoriaViva at all (owner decision 2026-12-18, #4846).
  if (isMemoriaVivaOffered()) {
    await allowMemory(page.request);
    await page.goto("/");
    await page.getByRole("button", { name: "MemoriaViva" }).click();
    const memoriaWindow = page.getByRole("region", { name: "MemoriaViva" });
    await expect(memoriaWindow.getByRole("heading", { name: "MemoriaViva" })).toBeVisible();
    // #4214: the window is one plain list with a Journal; the review queue is retired.
    await memoriaWindow.getByRole("button", { name: "Journal", exact: true }).click();
    await expect(memoriaWindow.getByRole("heading", { name: "Memory Journal" })).toBeVisible();
  }

  await page.goto("/");
  await page.getByRole("button", { name: "Knowledge Pods" }).click();
  const localKnowledgeWindow = page.getByRole("region", { name: "Knowledge Pods" });
  await expect(
    localKnowledgeWindow.getByRole("heading", { level: 1, name: "Knowledge Pods" }),
  ).toBeVisible();
  await expect(
    // The hub's one create menu (design-system/knowledge-pods.html).
    localKnowledgeWindow.getByRole("button", { exact: true, name: "Create pod" }),
  ).toBeVisible();

  assertNoPageErrors();
});

// Independent empty-model proof: real key events mutate Monaco's native input path on every
// required engine without relying on whole-buffer replacement.
test("editor edits and saves a known-empty governed file on every engine @smoke", async ({
  page,
  request,
  browserName,
}) => {
  const projectPath = createProjectFixture();
  const relativePath = "packages/keiko-cli/src/run.ts";
  const absolutePath = join(projectPath, relativePath);
  writeFileSync(absolutePath, "", "utf8");
  const assertNoPageErrors = collectPageErrors(page);

  const editorWindow = await openSmokeEditor(page, request, projectPath, relativePath);
  const content = "export const crossEngineEdit = true;";
  await enterInitialMonacoText(page, editorWindow, content, projectPath, browserName);
  await expect(editorWindow.locator('[data-field="save"]')).toHaveText("Unsaved");
  await editorWindow.getByRole("button", { name: "Save" }).click();
  await expect.poll(() => readFileSync(absolutePath, "utf8")).toBe(content);
  await expect(editorWindow.locator('[data-field="save"]')).toHaveText("Saved");

  assertNoPageErrors();
});
