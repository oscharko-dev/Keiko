import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { check, mustReject } from "../desktop/proof.mjs";
import { button, disk, edit, register, save, seedWindows, view } from "./driver.mjs";
import { assertFiles } from "./proof.mjs";

export const searchRoute = "/api/editor/workspace-search";
export const previewRoute = searchRoute + "/replace-preview";
export const applyRoute = searchRoute + "/replace-apply";
const needle = "ReviewNeedle";
const replaced = "Reviewed";
const dirty = "open.txt";
const closed = "closed.txt";
const original = { [dirty]: needle, [closed]: needle };
const changed = "External " + needle;
const pending = "Local interrupted";
const text = (name) => name + " continuation";

async function openBoth(page, theme, left, right) {
  const files = [
    {
      id: "peer",
      type: "files",
      x: 920,
      y: 24,
      w: 480,
      h: 660,
      z: 9,
      cfg: { root: right, rootBinding: "coding-repository" },
      max: false,
    },
    {
      id: "current",
      type: "editor",
      x: 24,
      y: 24,
      w: 860,
      h: 740,
      z: 10,
      cfg: { root: left, file: dirty, openFiles: [dirty], rootBinding: "coding-repository" },
      max: false,
    },
  ];
  await seedWindows(page, files);
  const editor = await view(page, left, theme);
  await expect(
    page.locator('[data-window-id="peer"] .tr-file[data-path="closed.txt"]'),
  ).toBeVisible();
  return editor;
}

async function focus(page, id) {
  const header = page.locator('[data-window-id="' + id + '"] [data-window-header]');
  await header.click({ position: { x: 120, y: 16 } });
}

export async function search(page, query) {
  await page.keyboard.press("ControlOrMeta+Shift+KeyF");
  const box = page.getByRole("searchbox", { name: "Search files and symbols" });
  await expect(box).toBeEnabled();
  await box.fill(query);
  return box;
}

export async function preview(page, root, replacement) {
  await page.getByLabel("Replacement", { exact: true }).fill(replacement);
  const [reply] = await Promise.all([
    page.waitForResponse((item) => item.url().endsWith(previewRoute)),
    button(page, "Preview replace").click(),
  ]);
  check(reply.request().postDataJSON().root === root, "editor-preview-root");
  return reply;
}

async function pairPreview(page, root) {
  await search(page, needle);
  const reply = await preview(page, root, replaced);
  check(reply.ok(), "editor-preview-denied");
  await expect(page.getByTestId("keiko-diff-file")).toHaveCount(2);
  await expect(button(page, "Apply reviewed replace")).toBeEnabled();
}

function assertUntouched(root, values) {
  assertFiles(values, { [dirty]: disk(root, dirty), [closed]: disk(root, closed) });
}

async function stalePreview(editor, peer) {
  const { page, root } = editor;
  await edit(editor, dirty, text(needle));
  await pairPreview(page, root);
  assertUntouched(root, original);
  writeFileSync(join(root, closed), changed);
  await focus(page, "current");
  await edit(editor, dirty, pending);
  // Return to the same live preview above the editor without creating a fresh one.
  await page.keyboard.press("ControlOrMeta+Shift+KeyF");
  await expect(button(page, "Apply reviewed replace")).toBeEnabled();
  await button(page, "Apply reviewed replace").click();
  await expect(
    page.getByText(/0 files applied\. 2 files reported conflicts/u).first(),
  ).toBeVisible();
  await expect(editor.pane.locator(".view-line", { hasText: pending })).toBeVisible();
  assertUntouched(root, { ...original, [closed]: changed });
  assertUntouched(peer, original);
  await mustReject("reviewed-file-changed", () =>
    assertUntouched(root, { [dirty]: pending, [closed]: "External " + replaced }),
  );
}

async function switchOwner(editor, peer) {
  const { page, root } = editor;
  await focus(page, "current");
  await edit(editor, dirty, text(needle));
  await pairPreview(page, root);
  await focus(page, "peer");
  await search(page, needle);
  await expect(page.locator(".srch-label")).toContainText("peer-root");
  await expect(button(page, "Apply reviewed replace")).toHaveCount(0);
  assertUntouched(peer, original);
  const reply = await preview(page, peer, replaced);
  check(reply.ok(), "peer-preview");
  await expect(button(page, "Apply reviewed replace")).toBeEnabled();
  await focus(page, "current");
  await pairPreview(page, root);
}

export async function supersede({ page, theme, root }) {
  const left = await register(page, root, "reviewed-root", original);
  const right = await register(page, root, "peer-root", original);
  const editor = await openBoth(page, theme, left, right);
  await stalePreview(editor, right);
  await switchOwner(editor, right);
  const [applied] = await Promise.all([
    page.waitForResponse((reply) => reply.url().endsWith(applyRoute)),
    button(page, "Apply reviewed replace").click(),
  ]);
  const { files, root: target } = applied.request().postDataJSON();
  check(
    applied.ok() && target === left && files.length === 1 && files[0].path === closed,
    "replace-target",
  );
  await expect(page.getByText("2 files applied.").first()).toBeVisible();
  assertUntouched(left, { ...original, [closed]: "External " + replaced });
  await focus(page, "current");
  await save(editor, dirty, text(replaced));
  assertUntouched(right, original);
}
