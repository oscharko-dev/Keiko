import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { EDITOR_HOT_EXIT_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/editor-hot-exit";
import { check, mustReject } from "../desktop/proof.mjs";
import { manualEditor } from "./manual.mjs";
import {
  button,
  disk,
  edit,
  headers,
  hotExit,
  input,
  openEditor,
  readSnapshot,
  register,
  save,
  activeTab,
  view,
} from "./driver.mjs";

const survivor = "survivor.txt";
const discarded = "discarded.txt";
const clean = "clean.txt";
const baseline = "on disk";
const oneMiB = 1024 * 1024;
const maximum = 8 * oneMiB;
const replacementBytes = 32;

async function discardInFlight(editor) {
  const { page, pane, root } = editor;
  let held;
  const release = Promise.withResolvers();
  const match = "**" + hotExit + "write";
  await page.route(
    match,
    async (route) => {
      const snapshot = route.request().postDataJSON().snapshot;
      const reply = await route.fetch();
      held = { snapshot, reply };
      await release.promise;
      await route.fulfill({ response: reply });
    },
    { times: 1 },
  );
  try {
    await input(editor, "this buffer was discarded");
    await expect.poll(() => Boolean(held)).toBe(true);
    const { snapshot, reply } = held;
    check(snapshot.relativePath === discarded && reply.ok(), "discard-write");
    const { snapshotRef } = await reply.json();
    const ref = { workspaceRoot: root, relativePath: discarded, snapshotRef };
    check((await readSnapshot(page, ref)) === snapshot.content, "discard-before");
    const close = pane.locator('[data-tab-close-file="discarded.txt"]');
    await close.click();
    const dialog = page.getByRole("dialog", { name: "Unsaved editor changes" });
    const deletion = page.waitForResponse(
      (item) =>
        item.url().endsWith(hotExit + "delete") &&
        item.request().postDataJSON().snapshotRef === snapshotRef,
    );
    const discard = button(dialog, "Discard").click().then(release.resolve);
    const [answer] = await Promise.all([deletion, discard]);
    check(answer.status() === 204, "discard-unacknowledged");
    await expect(close).toHaveCount(0);
    await assertDiscarded(page, ref);
    return { ref, snapshot };
  } finally {
    release.resolve();
  }
}

async function assertDiscarded(page, ref) {
  check((await readSnapshot(page, ref)) === null, "discard-resurrected");
}

async function store(page, snapshot) {
  const reply = await page.request.post(hotExit + "write", { headers, data: { snapshot } });
  check(reply.ok(), "recovery-fixture-write");
  const { snapshotRef, contentSizeBytes } = await reply.json();
  check(contentSizeBytes === Buffer.byteLength(snapshot.content), "recovery-fixture-charge");
  return {
    workspaceRoot: snapshot.workspaceRoot,
    relativePath: snapshot.relativePath,
    snapshotRef,
  };
}

// The installed BFF writes pressure entries into its real encrypted vault. The critical incoming
// writes, replacement, discard, recovery and save all travel through the installed Monaco UI.
async function pressure({ page, root }) {
  const entries = [];
  for (let i = 0; i < 8; i++) {
    const name = "pressure-" + String(i) + ".txt";
    const size = i === 7 ? oneMiB - replacementBytes : oneMiB;
    const content = (String(i) + " ").repeat(size / 2);
    writeFileSync(join(root, name), baseline, { flag: "wx" });
    const ref = await store(page, {
      schemaVersion: EDITOR_HOT_EXIT_SCHEMA_VERSION,
      workspaceRoot: root,
      relativePath: name,
      content,
      contentHash: createHash("sha256").update(content).digest("hex"),
      baseVersion: null,
      savedContentHash: null,
      paneId: "pressure",
      windowId: "release",
      updatedAt: Date.now(),
    });
    entries.push({ ref, content });
  }
  check(
    entries.reduce((sum, row) => sum + Buffer.byteLength(row.content), 0) ===
      maximum - replacementBytes,
    "pressure-size",
  );
  return entries;
}

async function retained(page, entries, evicted) {
  for (const [index, row] of entries.entries()) {
    const observed = await readSnapshot(page, row.ref);
    check(observed === (index === 0 && evicted ? null : row.content), "recovery-eviction");
  }
}

async function capacity(editor) {
  const entries = await pressure(editor);
  const { page } = editor;
  let last;
  for (const offset of [-1, 0, 1]) {
    const content = "D".repeat(replacementBytes + offset);
    const ref = await edit(editor, survivor, content);
    if (last) check(last.ref.snapshotRef === ref.snapshotRef, "recovery-replacement");
    check((await readSnapshot(page, ref)) === content, "recovery-current");
    await retained(page, entries, offset === 1);
    last = { ref, content };
  }
  await mustReject("recovery-eviction", () => retained(page, entries, false));
  return { ...last, entries };
}

async function restart({ page, desktop, theme }, root, entry, removed) {
  await desktop.restart();
  await page.reload();
  const editor = await view(page, root, theme);
  await retained(page, entry.entries, true);
  await assertDiscarded(page, removed.ref);
  check((await readSnapshot(page, entry.ref)) === entry.content, "recovery-restart");
  await button(editor.area, "Restore unsaved changes").click();
  await expect(editor.field).toHaveText("Unsaved");
  check(disk(root, survivor) === baseline, "recovery-unprompted-save");
  await save(editor, survivor, entry.content);
  check(
    disk(root, discarded) === baseline && disk(root, clean) === baseline,
    "recovery-cross-file",
  );
  await editor.area.locator('.tr-row[data-path="discarded.txt"]').click();
  await expect(editor.pane.locator('.ed-tab.active[data-tab-file="discarded.txt"]')).toBeVisible();
  await expect(editor.pane.locator(".view-line").filter({ hasText: baseline })).toBeVisible();
  await expect(button(editor.area, "Restore unsaved changes")).toHaveCount(0);
}

export async function recover(options) {
  const { page, theme } = options;
  const root = await register(page, options.root, "recovery", {
    [discarded]: baseline,
    [survivor]: baseline,
    [clean]: baseline,
  });
  const editor = await openEditor(page, root, theme, [discarded, survivor, clean]);
  const removed = await discardInFlight(editor);
  await editor.pane.locator('[data-tab-close-file="clean.txt"]').click();
  await expect(editor.pane.locator('[data-tab-close-file="clean.txt"]')).toHaveCount(0);
  await activeTab(editor, survivor);
  const entry = await capacity(editor);
  await restart(options, root, entry, removed);
  // This deliberately reintroduces the retired body into the disposable vault, then proves
  // that the very same read used at both checkpoints rejects it.
  await store(page, removed.snapshot);
  await mustReject("discard-resurrected", () => assertDiscarded(page, removed.ref));
  await manualEditor(options);
}
