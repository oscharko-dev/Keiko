import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { URL } from "node:url";
import { expect } from "@playwright/test";
import { workspaceStorageArgs } from "../../../lib/workspace-storage-fixture.mjs";
import { check } from "../desktop/proof.mjs";
import { assertTheme } from "../desktop/chat.mjs";

// The Playwright fixtures use compiled .js specifiers for sibling TS files. Node running the
// standalone installed lab needs only these two exact resolutions. Release the hook before use.
async function fixtures() {
  const directory = new URL("../../../../tests/e2e/support/", import.meta.url);
  const workspace = new URL("editorWorkspace.ts", directory).href;
  const chord = new URL("editor-chord.ts", directory).href;
  const pane =
    "../../../packages/keiko-ui/src/app/components/desktop/widgets/cards/editorPaneWindowId.js";
  const hook = registerHooks({
    resolve(specifier, context, next) {
      const workspaceAlias =
        context.parentURL === workspace && specifier === "./workspace-storage.js";
      const chordAlias = context.parentURL === chord && specifier === pane;
      if (workspaceAlias || chordAlias) return next(specifier.replace(/\.js$/u, ".ts"), context);
      return next(specifier, context);
    },
  });
  try {
    return { ...(await import(workspace)), ...(await import(chord)) };
  } finally {
    hook.deregister();
  }
}
const {
  firstPane,
  openEditorWorkspace,
  replaceEditorBuffer,
  seedEditorWindow,
  focusMonacoInput,
  selectAllInEditor,
} = await fixtures();

export async function selectDocument({ pane, page }) {
  await focusMonacoInput(pane);
  await selectAllInEditor(page, pane);
  await expect(pane.locator(".monaco-editor .selected-text").first()).toBeVisible();
}

export const headers = { "X-Keiko-CSRF": "1" };
export const hotExit = "/api/editor/hot-exit/";
export const button = (area, name) => area.getByRole("button", { name, exact: true });

export async function register(page, dir, label, files) {
  const path = join(dir, label);
  mkdirSync(path, { mode: 0o700 });
  const root = realpathSync(path);
  for (const [name, content] of Object.entries(files))
    writeFileSync(join(root, name), content, { flag: "wx" });
  const created = await page.request.post("/api/projects", {
    headers,
    data: { path: root, name: label },
  });
  check(created.ok(), "editor-project");
  return root;
}

export async function openEditor(page, root, theme, files, windowId = "editor-release") {
  await seedEditorWindow(page, {
    root,
    theme,
    active: files[0],
    openFiles: files,
    windowId,
    resetWorkspace: true,
  });
  await page.goto("/");
  return view(page, root, theme);
}

export async function seedWindows(page, files) {
  const seed = await page.addInitScript(
    ({ argument, storageKeys }) => {
      globalThis.localStorage.setItem(storageKeys.workspace, JSON.stringify(argument));
      globalThis.localStorage.setItem(storageKeys.view, JSON.stringify({ zoom: 1, x: 0, y: 0 }));
    },
    await workspaceStorageArgs(page, files),
  );
  try {
    await page.goto("/");
  } finally {
    await seed.dispose();
  }
}

export async function view(page, root, theme) {
  const area = await openEditorWorkspace(page);
  await assertTheme(page, theme);
  return paneFor(page, root, area);
}

export async function paneFor(page, root, area) {
  const pane = firstPane(area);
  const field = pane.locator('[data-field="save"]');
  await expect(pane.locator(".monaco-editor").first()).toBeVisible();
  return { page, area, pane, field, root };
}

export async function activeTab({ pane }, name) {
  await expect(pane.locator('[role="tab"][aria-selected="true"]')).toHaveAttribute(
    "data-tab-file",
    name,
  );
}

export function disk(root, name) {
  return readFileSync(join(root, name), "utf8");
}

function snapshot(response, root, name, text) {
  if (!response.url().endsWith(hotExit + "write")) return false;
  const entry = response.request().postDataJSON().snapshot;
  return entry.relativePath === name && entry.workspaceRoot === root && entry.content === text;
}

export async function edit({ page, pane, root, field }, name, content) {
  const [response] = await Promise.all([
    page.waitForResponse((item) => snapshot(item, root, name, content)),
    replaceEditorBuffer(page, pane, content, root),
  ]);
  await expect(field).toHaveText("Unsaved");
  check(response.ok(), "editor-snapshot-write");
  const { snapshotRef, suppressed } = await response.json();
  check(!suppressed && Boolean(snapshotRef), "editor-snapshot-unavailable");
  return { workspaceRoot: root, relativePath: name, snapshotRef };
}
export async function input({ page, pane, root }, content) {
  await replaceEditorBuffer(page, pane, content, root);
}

export async function readSnapshot(page, ref) {
  const reply = await page.request.post(hotExit + "read", { headers, data: ref });
  check(reply.ok(), "editor-snapshot-read");
  const row = await reply.json();
  check(
    typeof row.found === "boolean" && row.found === Boolean(row.snapshot),
    "editor-snapshot-shape",
  );
  return row.found ? row.snapshot.content : null;
}

export async function save({ area, field, root }, name, text) {
  await button(area, "Save").click();
  await expect(field).toHaveText("Saved");
  check(disk(root, name) === text, "editor-save-bytes");
}
