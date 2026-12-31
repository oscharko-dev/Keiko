import { workspaceStorageArgs } from "./support/workspace-storage.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import type { WorkspaceManifest, WorkspaceTrustStatus } from "@oscharko-dev/keiko-contracts";
import { encodeCodingAppSessionPairingFragment } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import { validateWorkspaceManifest } from "@oscharko-dev/keiko-contracts/runtime/workspace-manifest";
import { mintLauncherPairingAttestation } from "@oscharko-dev/keiko-server";

import { formatViolations, runAxe, seriousOrCritical } from "./support/axe.js";
import {
  cleanupEditorWorkspaces,
  createEditorWorkspace,
  EDITOR_SELECTORS,
  firstPane,
  openEditorWorkspace,
  openTreeFile,
  revokeEditorWorkspaceTrust,
} from "./support/editorWorkspace.js";
import { chooseKeikoOption } from "./support/keiko-select.js";
import { replaceEditorBuffer } from "./support/editor-chord.js";
import { FILE_HISTORY_APP_SESSION_LAUNCHER_SECRET } from "./support/file-history-2531.js";
import { clickWindowChromeButton } from "./support/window-chrome.js";

const FILE = "src/app.ts";
const MUTATION_HEADERS = { "X-Keiko-CSRF": "1" };
const SETTINGS_WINDOW = '.window[data-window-id="issue-2533-settings"]';
const INITIAL_VERSION = 'export const historyValue = "initial";\n';
const VERSION_ONE = 'export const historyValue = "one";\n';
const VERSION_TWO = 'export const historyValue = "two";\n';
// Deliberately UNSAVED, and deliberately carrying `historyValue` like every saved version: this is
// the buffer the hot-exit route persists an index record for, so the leak assertion below is asked
// about a body that genuinely exists and is genuinely pending (#2768).
const UNSAVED_VERSION = 'export const historyValue = "unsaved-hot-exit";\n';

type WorkspaceFixture = ReturnType<typeof createEditorWorkspace>;

interface CloseoutHarness {
  readonly alpha: WorkspaceFixture;
  readonly beta: WorkspaceFixture;
}

interface SettingsSnapshot {
  readonly profiles: {
    readonly etag: string;
    readonly revision: number;
  };
}

interface ProfileMutationResult {
  readonly profileRef: string;
}

interface SeedWindow {
  readonly id: string;
  readonly type: "editor" | "files" | "settings";
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly z: number;
  readonly cfg: Readonly<Record<string, unknown>>;
  readonly max: boolean;
}

interface ProfileSwitchResult {
  readonly page: Page;
  readonly durationMs: number;
}

function pairingFragment(): string {
  return encodeCodingAppSessionPairingFragment(
    mintLauncherPairingAttestation({
      secret: FILE_HISTORY_APP_SESSION_LAUNCHER_SECRET,
      requestId: `req_m11_closeout-${String(Date.now())}`,
      issuedAtMs: Date.now(),
    }),
  );
}

function createHarness(): CloseoutHarness {
  return {
    alpha: createEditorWorkspace([
      { path: "package.json", content: '{"name":"m11-alpha","private":true}\n' },
      { path: FILE, content: INITIAL_VERSION },
    ]),
    beta: createEditorWorkspace([
      { path: "package.json", content: '{"name":"m11-beta","private":true}\n' },
      { path: "src/beta.ts", content: "export const beta = true;\n" },
    ]),
  };
}

async function registerProject(
  request: APIRequestContext,
  root: string,
  name: string,
): Promise<void> {
  const response = await request.post("/api/projects", {
    headers: MUTATION_HEADERS,
    data: { path: root, name },
  });
  expect(response.ok(), await response.text()).toBe(true);
}

function manifestFromList(value: unknown, root: string): WorkspaceManifest {
  if (typeof value !== "object" || value === null || !("manifests" in value)) {
    throw new Error("M11 workspace manifest list is unavailable.");
  }
  const manifests = value.manifests;
  if (!Array.isArray(manifests)) throw new Error("M11 workspace manifest list is invalid.");
  for (const candidate of manifests as readonly unknown[]) {
    if (!validateWorkspaceManifest(candidate).ok) continue;
    const manifest = candidate as WorkspaceManifest;
    if (manifest.roots.some((entry) => entry.canonicalRoot === root)) return manifest;
  }
  throw new Error("M11 workspace manifest is missing.");
}

async function addSecondRoot(request: APIRequestContext, harness: CloseoutHarness): Promise<void> {
  const list = await request.get("/api/workspaces");
  expect(list.ok(), await list.text()).toBe(true);
  const manifest = manifestFromList(await list.json(), harness.alpha.root);
  const actor = manifest.roots.find((root) => root.canonicalRoot === harness.alpha.root);
  if (actor === undefined) throw new Error("M11 actor root is unavailable.");
  const response = await request.post(`/api/workspaces/${manifest.workspaceId}/roots`, {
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
      projectPath: harness.beta.root,
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
}

async function createFocusedProfile(request: APIRequestContext, root: string): Promise<string> {
  const settings = await request.get("/api/editor/settings", { params: { root } });
  expect(settings.ok(), await settings.text()).toBe(true);
  const snapshot = (await settings.json()) as SettingsSnapshot;
  const response = await request.patch("/api/editor/settings/profiles", {
    headers: {
      ...MUTATION_HEADERS,
      "If-Match": snapshot.profiles.etag,
      "Idempotency-Key": "issue-2533-create-focused-profile",
    },
    data: {
      schemaVersion: "1",
      root,
      action: "create",
      displayName: "Focused M11",
      expectedRevision: snapshot.profiles.revision,
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return ((await response.json()) as ProfileMutationResult).profileRef;
}

function seededWindows(root: string): readonly SeedWindow[] {
  return [
    {
      id: "issue-2533-editor",
      type: "editor",
      x: 12,
      y: 12,
      w: 1040,
      h: 980,
      z: 10,
      cfg: { root, file: FILE, openFiles: [FILE] },
      max: false,
    },
    {
      id: "issue-2533-files",
      type: "files",
      x: 1064,
      y: 12,
      w: 360,
      h: 980,
      z: 11,
      cfg: { root },
      max: false,
    },
    {
      id: "issue-2533-settings",
      type: "settings",
      x: 1436,
      y: 12,
      w: 460,
      h: 980,
      z: 12,
      cfg: {},
      max: false,
    },
  ];
}

async function seedWindows(page: Page, root: string): Promise<void> {
  await page.addInitScript(
    ({ argument: windows, storageKeys }) => {
      window.localStorage.setItem("keiko.theme", "dark");
      window.localStorage.setItem(storageKeys.view, JSON.stringify({ zoom: 1, x: 0, y: 0 }));
      const seededKey = "keiko.e2e.issue-2533-seeded";
      if (window.sessionStorage.getItem(seededKey) === "1") return;
      window.localStorage.setItem(storageKeys.workspace, JSON.stringify(windows));
      window.sessionStorage.setItem(seededKey, "1");
    },
    await workspaceStorageArgs(page, seededWindows(root)),
  );
}

async function replacePage(page: Page, windows: readonly SeedWindow[]): Promise<Page> {
  const browser = page.context().browser();
  if (browser === null) throw new Error("M11 closeout browser is unavailable.");
  const origin = new URL(page.url()).origin;
  await page.context().close();
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const replacement = await context.newPage();
  await replacement.addInitScript(
    ({ argument: value, storageKeys }) => {
      window.localStorage.setItem("keiko.theme", "dark");
      window.localStorage.setItem(storageKeys.view, JSON.stringify({ zoom: 1, x: 0, y: 0 }));
      window.localStorage.setItem(storageKeys.workspace, JSON.stringify(value));
      // Positive control for the leak probe's sessionStorage arm. The journey writes nothing to
      // sessionStorage of its own, so without a value planted here a broken reader and an empty sink
      // are indistinguishable and the probe's negative would mean nothing.
      window.sessionStorage.setItem("keiko.e2e.storage-probe", "session-sink-reachable");
    },
    await workspaceStorageArgs(replacement, windows),
  );
  await replacement.goto(`${origin}/${pairingFragment()}`);
  return replacement;
}

/**
 * How long a root tab may take to appear before we call it missing.
 *
 * Deliberately far below the 180s test timeout: the point is that a tab which never renders fails
 * HERE, naming the tab, instead of being absorbed into a bare "Test timeout exceeded" at the end of
 * the run. Generous enough that a slow CI bootstrap is not mistaken for a missing tab.
 */
const ROOT_TAB_TIMEOUT_MS = 30_000;

/**
 * Whether a root tab is currently the selected one.
 *
 * The single `getAttribute` call this replaces looked harmless and was not, for two reasons. It
 * waits only for ATTACHMENT and then samples once, so on a bootstrap slow enough that the tab has
 * not rendered yet it blocks until the whole test times out — 180 seconds spent to learn nothing,
 * and a failure message that names a `getAttribute` call rather than the tab that never appeared.
 * That is exactly how this spec failed on `dev` (run 30985220224). And because `aria-selected` is
 * set asynchronously during bootstrap, a single sample can observe the value of a tab that is
 * about to become selected anyway.
 *
 * Waiting for visibility first fixes the first half. The caller asserting the END STATE rather than
 * trusting its own click fixes the second — see `selectRootTab`.
 */
async function rootTabIsSelected(tab: Locator): Promise<boolean> {
  await expect(tab).toBeVisible({ timeout: ROOT_TAB_TIMEOUT_MS });
  return (await tab.getAttribute("aria-selected")) === "true";
}

// Scope root selection separately from the Editor's open-document tablist.
function rootTab(page: Page, displayName: string): Locator {
  return page
    .locator('[role="tablist"][aria-label="Editor workspace roots"]')
    .first()
    .locator('[role="tab"]')
    .filter({ hasText: displayName });
}

// Await this root's selected state rather than infer it from an issued click or bootstrap sample.
async function selectRootTab(tab: Locator): Promise<void> {
  if (!(await rootTabIsSelected(tab))) await tab.click();
  await expect(tab).toHaveAttribute("aria-selected", "true", { timeout: ROOT_TAB_TIMEOUT_MS });
}

async function openTrustManagement(page: Page): Promise<void> {
  await page.keyboard.press("ControlOrMeta+Shift+KeyP");
  const query = page.getByRole("combobox", { name: "Command query" });
  await query.fill(">Open Workspace Trust");
  const option = page.getByRole("option").filter({ hasText: "Open Workspace Trust" });
  await expect(option).toHaveCount(1);
  await expect(option).toHaveAttribute("aria-selected", "true");
  await expect(query).toBeFocused();
  await query.press("Enter");
  await expect(query).toBeHidden();
  await expect(page.getByTestId("workspace-trust-panel")).toBeVisible();
}

function trustCard(page: Page, root: string): Locator {
  return page.getByTestId("workspace-trust-root").filter({ hasText: root });
}

async function grantAlphaFromManagement(page: Page, root: string): Promise<void> {
  const card = trustCard(page, root);
  await expect(card).toHaveCount(1);
  const trust = card.getByRole("button", { name: "Trust", exact: true });
  await expect(trust).toBeEnabled();
  await trust.click();
  const response = page.waitForResponse(
    (value) =>
      value.request().method() === "POST" && value.url().endsWith("/api/editor/verification/trust"),
  );
  await page
    .getByRole("alertdialog", { name: "Trust this workspace?" })
    .getByRole("button", { name: "Trust workspace", exact: true })
    .click();
  const confirmed = await response;
  expect(confirmed.ok()).toBe(true);
  expect((await confirmed.json()) as WorkspaceTrustStatus).toMatchObject({
    projectId: root,
    trust: "trusted",
  });
  await expect(card.locator("output[data-trust='trusted']")).toBeVisible();
}

async function keepBetaRestrictedFromManagement(page: Page, root: string): Promise<void> {
  const card = trustCard(page, root);
  await expect(card).toHaveCount(1);
  await expect(card.locator("output[data-trust='restricted']")).toBeVisible();
  const trust = card.getByRole("button", { name: "Trust", exact: true });
  await expect(trust).toBeEnabled();
  await trust.click();
  await page
    .getByRole("alertdialog", { name: "Trust this workspace?" })
    .getByRole("button", { name: "Cancel", exact: true })
    .click();
  await expect(card.locator("output[data-trust='restricted']")).toBeVisible();
  await expectRootTrust(page.request, root, "restricted");
}

async function restrictBetaAndExpectAlphaTrusted(
  page: Page,
  harness: CloseoutHarness,
): Promise<void> {
  await openTrustManagement(page);
  await grantAlphaFromManagement(page, harness.alpha.root);
  await keepBetaRestrictedFromManagement(page, harness.beta.root);
  await clickWindowChromeButton(
    page.getByRole("region", { name: /^Workspace Trust/u }),
    "Close Workspace Trust window",
  );
  await selectRootTab(rootTab(page, "M11 Root Beta"));
  await expect(page.getByRole("alertdialog", { name: "Trust this workspace?" })).toHaveCount(0);
  await expect(page.getByTestId("workspace-trust-banner-editor")).toHaveCount(0);
  await expect(
    page
      .locator("[data-root-group]")
      .filter({ has: page.getByRole("button", { name: /^M11 Root Beta /u }) })
      .getByLabel("Restricted Mode"),
  ).toBeVisible();
  await selectRootTab(rootTab(page, "M11 Root Alpha"));
  await expect(
    page
      .locator("[data-root-group]")
      .filter({ has: page.getByRole("button", { name: /^M11 Root Alpha /u }) })
      .getByLabel("Trusted workspace"),
  ).toBeVisible();
  await expectRootTrust(page.request, harness.alpha.root, "trusted");
}

async function switchProfile(page: Page, root: string): Promise<ProfileSwitchResult> {
  await rootTab(page, "M11 Root Alpha").click();
  const settingsWindow = seededWindows(root).filter((window) => window.type === "settings");
  const settingsPage = await replacePage(page, settingsWindow);
  const settings = settingsPage.locator(SETTINGS_WINDOW);
  await settings.getByRole("button", { name: "Editor" }).click();
  await expect(settings.getByText("Current profile: Default")).toBeVisible();
  const profile = settings.getByRole("combobox", { name: "Profile" });
  await expect(profile).toBeEnabled();
  await chooseKeikoOption(profile, "Focused M11");
  const startedAt = Date.now();
  const switched = settingsPage.waitForResponse(
    (response) =>
      response.request().method() === "PATCH" &&
      response.url().endsWith("/api/editor/settings/profiles"),
  );
  await settings.getByRole("button", { name: "Switch", exact: true }).click();
  expect((await switched).ok()).toBe(true);
  await expect(settings.getByText("Current profile: Focused M11")).toBeVisible();
  const durationMs = Date.now() - startedAt;
  return { page: await replacePage(settingsPage, seededWindows(root)), durationMs };
}

async function saveVersion(
  page: Page,
  pane: Locator,
  content: string,
  workspaceRoot: string,
): Promise<void> {
  await replaceEditorBuffer(page, pane, content, workspaceRoot);
  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === "PATCH" && response.url().endsWith("/api/files/content"),
  );
  await pane.getByRole("button", { name: "Save", exact: true }).click();
  expect((await saved).ok()).toBe(true);
}

/**
 * Issue #2768 — the leak probe reads three sinks, but only two could ever answer. The journey
 * saved every edit, so the editor was never dirty, so the hot-exit effect never ran and the
 * IndexedDB index was not merely clean — it did not exist. Both halves of that arm were vacuous:
 * "did the reader work" and "is there a leak" were answered by the same empty result, and the
 * `localStorage`-seeded control could not tell them apart because it is a different sink.
 *
 * The fix is to make the journey produce the state, not to relax the assertion: one deliberate
 * unsaved edit, driven through the product's own hot-exit write route (the dirty-buffer effect in
 * EditorRuntimeWidget, debounced, which POSTs the body to the server and persists a CONTENT-FREE
 * index record to IndexedDB). Waiting on that POST anchors the wait on the product's own signal
 * rather than on a sleep, and it is the request whose body is the thing that must not also land in
 * the browser.
 */
async function leaveUnsavedHotExitEdit(
  page: Page,
  pane: Locator,
  workspaceRoot: string,
): Promise<void> {
  // `restoreOldest` leaves the history panel open, and it overlays the editor surface — typing has
  // to reach Monaco, so close it through its own control rather than clicking past it.
  await pane.getByRole("button", { name: "Close file history" }).click();
  await expect(page.locator("aside[aria-label='File history']")).toHaveCount(0);
  const persisted = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/api/editor/hot-exit/write"),
  );
  await replaceEditorBuffer(page, pane, UNSAVED_VERSION, workspaceRoot);
  expect((await persisted).ok()).toBe(true);
  // The index write is a separate IndexedDB transaction the POST only precedes, so settle on the
  // product's own observable outcome — the dirty marker the same effect gates on — before dumping.
  await expect(pane.locator(`${EDITOR_SELECTORS.tab}[data-dirty="true"]`).first()).toBeVisible();
  // Restore the surface this journey still scans for accessibility further down.
  await openFileHistory(pane);
  await expect(page.locator("aside[aria-label='File history']")).toBeVisible();
}

async function restoreOldest(page: Page, pane: Locator): Promise<number> {
  await openFileHistory(pane);
  const rows = pane.locator("li[data-entry-ref]");
  await expect(rows).toHaveCount(2);
  const startedAt = Date.now();
  await rows.last().getByRole("button", { name: "Restore", exact: true }).click();
  const restored = page.waitForResponse(
    (response) =>
      response.request().method() === "PATCH" && response.url().endsWith("/api/files/content"),
  );
  await page.getByRole("alertdialog").getByRole("button", { name: "Restore version" }).click();
  expect((await restored).ok()).toBe(true);
  await expect(pane.locator("li[data-entry-ref]")).toHaveCount(3);
  return Date.now() - startedAt;
}

async function openFileHistory(pane: Locator): Promise<void> {
  await pane.locator('summary[aria-label="More file actions"]').click();
  await pane.getByRole("button", { name: "Open file history" }).click();
}

// The settings window opens on its Models tab. Scanning it in that state answers a question the
// closeout never asked — the M11 claim is about the profile surface — so the Editor tab is opened
// and its profile controls are proven present before any axe scan of this window (#2626).
async function openProfileSettingsSurface(page: Page): Promise<void> {
  const settings = page.locator(SETTINGS_WINDOW);
  await settings.getByRole("button", { name: "Editor" }).click();
  await expect(settings.getByText("Current profile: Focused M11")).toBeVisible();
  await expect(settings.getByRole("combobox", { name: "Profile" })).toBeVisible();
}

// Every durable browser sink, not localStorage alone: the editor's hot-exit index lives in
// IndexedDB and is content-free by contract, so a probe that cannot see IndexedDB cannot observe
// the regression that would matter most. `storageState` covers cookies, localStorage, and
// IndexedDB for every origin in the context; sessionStorage is read separately because storage
// state does not carry it.
//
// sessionStorage is read through the documented `length`/`key(i)` API rather than by serializing
// the `Storage` object. Chromium does expose stored entries as own-enumerable named properties, so
// `JSON.stringify(sessionStorage)` happens to work there — but that is an engine detail, and a
// leak probe that depends on it reports "clean" without looking on any engine that differs.
async function browserStorageDump(page: Page): Promise<string> {
  const state = await page.context().storageState({ indexedDB: true });
  const session = await page.evaluate(() => {
    const entries: Record<string, string> = {};
    for (let index = 0; index < window.sessionStorage.length; index += 1) {
      const key = window.sessionStorage.key(index);
      if (key !== null) entries[key] = window.sessionStorage.getItem(key) ?? "";
    }
    return JSON.stringify(entries);
  });
  return `${JSON.stringify(state)}\n${session}`;
}

async function expectAxeGreen(page: Page, selector: string): Promise<void> {
  const violations = seriousOrCritical(await runAxe(page, selector));
  expect(violations, formatViolations(violations)).toEqual([]);
}

// Until #2605 this surface had a tolerated critical finding: the scan asserted the exact known
// violation on exactly two nodes. The defect is fixed — no tree role owns anything but treeitem
// rows, and each root is a disclosure that holds its own file tree (#4378) — so the Explorer is held to the same zero-violation bar as Settings and history. This is
// deliberately a strengthening: the previous form would have FAILED once the surface became clean.

/**
 * The grant read back from the governed route, which is what "the profile switch did not alter
 * trust" actually means. Asserting the absence of the trust banner instead would also assert that
 * the catalog read succeeded on the replaced page — a different property, and one this journey does
 * not control.
 */
async function expectRootTrust(
  request: APIRequestContext,
  root: string,
  trust: "trusted" | "restricted",
): Promise<void> {
  const response = await request.get("/api/editor/verification/trust", {
    params: { projectId: root },
  });
  expect(response.ok(), await response.text()).toBe(true);
  expect((await response.json()) as WorkspaceTrustStatus).toMatchObject({ projectId: root, trust });
}

async function prepareCloseoutJourney(
  page: Page,
): Promise<{ readonly harness: CloseoutHarness; readonly switched: ProfileSwitchResult }> {
  const harness = createHarness();
  await page.goto(`/${pairingFragment()}`);
  await expect.poll(() => page.url()).not.toContain("keiko-app-session");
  await registerProject(page.request, harness.alpha.root, "M11 Root Alpha");
  await registerProject(page.request, harness.beta.root, "M11 Root Beta");
  await addSecondRoot(page.request, harness);
  await revokeEditorWorkspaceTrust(page.request, harness.beta.root);
  await createFocusedProfile(page.request, harness.alpha.root);
  await seedWindows(page, harness.alpha.root);
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto("/");
  await openEditorWorkspace(page, { dismissTrustPrompt: false });
  await restrictBetaAndExpectAlphaTrusted(page, harness);
  return { harness, switched: await switchProfile(page, harness.alpha.root) };
}

async function reopenTrustedAlphaAfterProfileSwitch(
  page: Page,
  harness: CloseoutHarness,
): Promise<Locator> {
  // Root selection stays prompt-free; replacing the page must preserve both server decisions.
  const alphaTab = rootTab(page, "M11 Root Alpha");
  await selectRootTab(alphaTab);
  const editor = await openEditorWorkspace(page, { dismissTrustPrompt: false });
  await expect(page.getByRole("alertdialog", { name: "Trust this workspace?" })).toHaveCount(0);
  await expectRootTrust(page.request, harness.alpha.root, "trusted");
  await expectRootTrust(page.request, harness.beta.root, "restricted");
  await editor.locator(`${EDITOR_SELECTORS.treeRow}[data-path="src"]`).click();
  await openTreeFile(editor, FILE);
  return editor;
}

test.afterAll(() => {
  cleanupEditorWorkspaces();
});

test("mixed-trust multi-root, profile switching, and local-history restore compose end to end", async ({
  page,
}, testInfo) => {
  const { harness, switched } = await prepareCloseoutJourney(page);
  const journeyPage = switched.page;
  const editor = await reopenTrustedAlphaAfterProfileSwitch(journeyPage, harness);
  const pane = firstPane(editor);
  await saveVersion(journeyPage, pane, VERSION_ONE, harness.alpha.root);
  // Read the oldest checkpoint's content from disk instead of hard-coding it (the sibling #2531
  // journey established this pattern): `replaceEditorBuffer` now VERIFIES the replacement rather
  // than assuming it, but what restore must guarantee is exactly "the file equals the oldest
  // checkpoint", and asserting that directly stays independent of how the buffer got there.
  const oldestContent = readFileSync(join(harness.alpha.root, FILE), "utf8");
  await saveVersion(journeyPage, pane, VERSION_TWO, harness.alpha.root);
  const historyRestoreMs = await restoreOldest(journeyPage, pane);
  expect(readFileSync(join(harness.alpha.root, FILE), "utf8")).toBe(oldestContent);
  await leaveUnsavedHotExitEdit(journeyPage, pane, harness.alpha.root);
  const storage = await browserStorageDump(journeyPage);
  // Assert on booleans and carry the diagnosis in the message, never in the subject: a failing
  // `toContain` prints what it searched, and here that is every browser sink including cookies —
  // the failure report would publish into CI logs the very content this assertion exists to prove
  // absent, plus session material besides.
  //
  // Self-check EVERY reader before trusting its negative, or a dump that captured nothing satisfies
  // the leak assertion vacuously. One control per sink, because a control in one sink says nothing
  // about another: `keiko.workspace.v4` is localStorage, the seeded probe is sessionStorage, and
  // `snapshotRef` is a field only a real EditorHotExitIndexRecordV2 carries — so it proves the
  // IndexedDB arm reached the `keiko-editor-hot-exit` database, its store, AND a record inside it.
  //
  // #2768: that third control did not exist, and neither did the state it needed. The journey saved
  // every edit, so the editor was never dirty and the hot-exit index was never written — the
  // IndexedDB arm of this probe reported "clean" about a database that did not exist and could not
  // have failed. `leaveUnsavedHotExitEdit` above is what makes this arm answerable.
  expect(storage.includes("keiko.workspace.v4"), "localStorage arm read no state").toBe(true);
  expect(storage.includes("session-sink-reachable"), "sessionStorage arm read no state").toBe(true);
  expect(storage.includes("snapshotRef"), "IndexedDB arm read no hot-exit index record").toBe(true);
  // `historyValue` is the one identifier every version shares — saved AND the pending unsaved one —
  // so any leaked body carries it. The hot-exit index is content-free by contract: it holds hashes,
  // sizes, and a server-side `snapshotRef`, never the buffer. That contract is what is under test.
  expect(storage.includes("historyValue"), "a checkpoint body reached browser storage").toBe(false);
  await expectAxeGreen(journeyPage, "[data-multi-root-explorer]");
  await openProfileSettingsSurface(journeyPage);
  await expectAxeGreen(journeyPage, SETTINGS_WINDOW);
  await expectAxeGreen(journeyPage, "aside[aria-label='File history']");
  const metrics = {
    profileSwitchMs: switched.durationMs,
    historyRestoreMs,
  };
  await testInfo.attach("editor-m11-closeout-metrics.json", {
    body: Buffer.from(`${JSON.stringify(metrics, null, 2)}\n`, "utf8"),
    contentType: "application/json",
  });
  const screenshot = testInfo.outputPath("editor-m11-closeout.png");
  await journeyPage.screenshot({ animations: "disabled", path: screenshot });
  await testInfo.attach("editor-m11-closeout.png", { path: screenshot, contentType: "image/png" });
});
