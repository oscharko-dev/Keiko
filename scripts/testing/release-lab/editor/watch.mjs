import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { URL } from "node:url";
import { expect } from "@playwright/test";
import { check, mustReject } from "../desktop/proof.mjs";
import { assertTheme } from "../desktop/chat.mjs";
import { button, disk, edit, paneFor, register, save, seedWindows } from "./driver.mjs";

const file = "concurrent.txt";
const latest = "externalRevision12";
const banner = (area) => area.getByTestId("editor-external-change-banner");
const watch = (url) => url.pathname === "/api/editor/workspace-watch/events";

// Two visible Editor windows in one Keiko desktop share a single EventSource per root.
// Separate tabs can suspend the inactive tab's stream before the external write.
async function openWatched(page, root, theme) {
  // Fit both windows and the original and modified Monaco surfaces side by side.
  await page.setViewportSize({ width: 3200, height: 1080 });
  const windows = ["First", "Second"].map((id, index) => ({
    id,
    type: "editor",
    x: 12 + index * 1510,
    y: 16,
    w: 1500,
    h: 800,
    z: 10 + index,
    cfg: { root, file, openFiles: [file] },
    max: false,
  }));
  const [response] = await Promise.all([
    page.waitForResponse((item) => watch(new URL(item.url()))),
    seedWindows(page, windows),
  ]);
  check(response.status() === 200, "watch-subscription");
  await assertTheme(page, theme);
  const areas = windows.map(({ id }) =>
    page.locator('[data-window-id="' + id + '"] .editor-workspace'),
  );
  for (const area of areas) await expect(area).toHaveAttribute("data-trust-settled", "true");
  const prompt = page.getByRole("alertdialog", { name: /Trust this workspace/iu });
  for (let i = 0; i < windows.length && (await prompt.count()) > 0; i++) {
    await button(prompt.last(), "Stay restricted").click();
  }
  await expect(prompt).toHaveCount(0);
  return Promise.all(areas.map((area) => paneFor(page, root, area)));
}

async function dirty(editor, label) {
  const draft = "draft" + label;
  await edit(editor, file, draft);
  return { ...editor, draft };
}

async function pauseWatch({ page }) {
  let request;
  const release = Promise.withResolvers();
  const handler = async (route) => {
    request = route.request();
    await release.promise;
    await route.continue();
  };
  await page.route(watch, handler, { times: 1 });
  return {
    disconnected: async () => {
      await expect.poll(() => Boolean(request)).toBe(true);
      const last = new URL(request.url()).searchParams.get("lastEventId");
      check(last !== null && Number(last) > 0, "watch-no-cursor");
    },
    resume: async () => {
      const reply = page.waitForResponse((item) => item.request() === request);
      release.resolve();
      check((await reply).status() === 200, "watch-reconnect");
    },
    release: () => release.resolve(),
  };
}

async function watchState(page, root) {
  const snapshot = await page.request.get("/api/editor/workspace-watch/snapshot", {
    params: { root },
  });
  check(snapshot.status() === 200, "watch-snapshot");
  return snapshot.json();
}

async function observeEdit(editors, root) {
  const [{ page }] = editors;
  const before = await watchState(page, root);
  check(before.subscriberCount === 1, "watch-subscription-count");
  check(before.health === "healthy" && before.nativeWatcherCount === 1, "watch-not-ready");
  writeFileSync(join(root, file), "observedBeforeDisconnect");
  try {
    await Promise.all(
      editors.map((editor) => expect(banner(editor.area)).toContainText("unsaved edits")),
    );
  } catch (error) {
    const after = await watchState(page, root);
    check(after.subscriberCount === 1, "watch-lost-subscription");
    check(after.sequence > before.sequence, "watch-no-event");
    throw error;
  }
}

async function interrupt(desktop, editors, root) {
  await observeEdit(editors, root);
  const held = await pauseWatch(editors[0]);
  try {
    // Only the real shared watch reconnect is deferred across the server process restart.
    await desktop.restart();
    await held.disconnected();
    for (let sequence = 1; sequence <= 12; sequence++) {
      const staging = join(root, "replacement.txt");
      writeFileSync(staging, "externalRevision" + String(sequence), { flag: "wx" });
      renameSync(staging, join(root, file));
    }
    check(disk(root, file) === latest, "external-replacement");
    await held.resume();
  } finally {
    held.release();
  }
}

async function inspectWatch({ area, page, pane, draft }) {
  const gap = area.getByTestId("editor-workspace-watch-status");
  await expect(gap).toContainText("File list needs updating.");
  await button(gap, "Refresh").click();
  const dialog = page.getByRole("dialog", { name: "Discard unsaved changes?" });
  await button(dialog, "Cancel").click();
  await expect(pane.locator(".view-line").filter({ hasText: draft })).toBeVisible();
  await button(banner(area), "Compare").click();
  const diff = page.getByTestId("keiko-diff-editor");
  await expect(
    diff.locator(".original-in-monaco-diff-editor .view-line", { hasText: latest }),
  ).toBeVisible();
  await expect(
    diff.locator(".modified-in-monaco-diff-editor .view-line", { hasText: draft }),
  ).toBeVisible();
  await button(area, "Close compare").click();
  await expect(pane.locator(".view-line").filter({ hasText: draft })).toBeVisible();
}

function assertStaleRejected(response) {
  check(response.status() === 409, "stale-save-accepted");
}
function saveResponse(page, content) {
  return page.waitForResponse(
    (item) =>
      item.request().method() === "PATCH" &&
      item.url().endsWith("/api/files/content") &&
      item.request().postDataJSON().content === content,
  );
}

async function rejectStale({ page, pane, field, draft, root }) {
  const reply = await saveResponse(page, draft);
  assertStaleRejected(reply);
  await expect(field).toHaveText("Conflict");
  await expect(pane.locator(".view-line").filter({ hasText: draft })).toBeVisible();
  check(disk(root, file) === latest, "stale-disk-write");
}

async function concurrentSaves(page, editors) {
  const held = [];
  const release = Promise.withResolvers();
  await page.route(
    "**/api/files/content",
    async (route) => {
      held.push(route.request().postDataJSON().content);
      await release.promise;
      await route.continue();
    },
    { times: editors.length },
  );
  const submit = async () => {
    try {
      // Serialize the mouse gestures, then release both real PATCHes in the same turn.
      for (const editor of editors) await button(editor.area, "Save").click();
      await expect.poll(() => held.length).toBe(editors.length);
      check(
        editors.every(({ draft }) => held.includes(draft)),
        "watch-missing-save",
      );
    } finally {
      release.resolve();
    }
  };
  await Promise.all([...editors.map(rejectStale), submit()]);
}

async function retry(editor) {
  await button(editor.area, "Reload").click();
  const modal = editor.page.getByRole("dialog", { name: "Discard unsaved changes?" });
  await button(modal, "Discard and reload").click();
  await expect(editor.field).toHaveText("Saved");
  await expect(editor.pane.locator(".view-line").filter({ hasText: latest })).toBeVisible();
  const content = latest + "Merged";
  await edit(editor, file, content);
  const [accepted] = await Promise.all([
    saveResponse(editor.page, content),
    save(editor, file, content),
  ]);
  check(accepted.ok(), "editor-retry-denied");
  await mustReject("stale-save-accepted", () => assertStaleRejected(accepted));
}

export async function conflict({ desktop, page, theme, root }) {
  const directory = await register(page, root, "watch", { [file]: "initial" });
  const [left, right] = await openWatched(page, directory, theme);
  const first = await dirty(left, "First");
  const second = await dirty(right, "Second");
  const editors = [first, second];
  await interrupt(desktop, editors, directory);
  for (const editor of editors) await inspectWatch(editor);
  await concurrentSaves(page, editors);
  await retry(first);
  await expect(second.pane.locator(".view-line").filter({ hasText: second.draft })).toBeVisible();
}
