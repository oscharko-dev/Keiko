import { expect, type Locator, type Page } from "@playwright/test";
import { openEditorWorkspace, seedEditorWindow } from "./editorWorkspace.js";

const MUTATION_HEADERS = { "X-Keiko-CSRF": "1" };

// "ControlOrMeta", NOT `editorModifier`: `workspace.commands` is a PRODUCT shortcut (the
// CommandPalette shell component, i18n key `commandPalette.query` — "Command
// query" below), and the product resolves its modifier from `navigator.platform`
// (useKeyboardShortcuts' detectPlatform). Playwright's device presets override the userAgent but
// NOT navigator.platform, so on a Mac the page still reports "MacIntel" and the product waits for
// metaKey — which is exactly what the host-derived "ControlOrMeta" sends. `editorModifier` reads
// the userAgent and would send Control here, failing on every real Mac (see
// a11y.smoke.spec.ts's `openCommandPalette`, which proves this same chord both ways). It is the
// right helper for MONACO chords only; see support/editor-chord.ts.
export const PALETTE_CHORD = "ControlOrMeta+Shift+KeyP";

export async function openVerificationEditor(
  page: Page,
  root: string,
  active: string,
  openFiles: readonly string[],
): Promise<Locator> {
  const project = await page.request.post("/api/projects", {
    headers: MUTATION_HEADERS,
    data: { path: root, name: "Editor verification E2E" },
  });
  expect(project.ok(), await project.text()).toBe(true);
  // The global folder selector is the human authorization point for a selected root. This fixture
  // registers that choice through the same governed trust route before opening the editor; the
  // managed editor intentionally exposes no second trust command or prompt for the active root.
  const trust = await page.request.post("/api/editor/verification/trust", {
    headers: MUTATION_HEADERS,
    data: { projectId: root },
  });
  expect(trust.status(), await trust.text()).toBe(200);
  await seedEditorWindow(page, { root, active, openFiles: [...openFiles] });
  await page.goto("/");
  return openEditorWorkspace(page);
}

// Drives Issue #2212's command palette exactly as a user would: open it in "commands" mode with the
// real keybinding, type enough of the target command's title to uniquely match it, then activate the
// top (only) result. Throws (via the `option` locator's own timeout) if the command never becomes
// available — e.g. because the run-affordance wiring this test exists to prove is broken.
export async function runPaletteCommand(page: Page, commandTitle: string): Promise<void> {
  await page.keyboard.press(PALETTE_CHORD);
  const combobox = page.getByRole("combobox", { name: "Command query" });
  await expect(combobox).toBeVisible();
  await combobox.fill(`>${commandTitle}`);
  const option = page.getByRole("option").filter({ hasText: commandTitle }).first();
  await expect(option).toBeVisible();
  await option.click();
}
