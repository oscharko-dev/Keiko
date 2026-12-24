import { URLSearchParams } from "node:url";
import { expect } from "@playwright/test";
import { activateChatModel } from "../../../../tests/e2e/support/chat-model-activation.ts";
import { workspaceStorageArgs } from "../../../lib/workspace-storage-fixture.mjs";
import { assertTheme } from "./chat.mjs";
import { prepareUpgrade, snapshot } from "./history-store.mjs";
import { assertHistory, check, mustReject } from "./proof.mjs";

async function openActive(page, { active, deleted, projectPath, initial }, theme) {
  await activateChatModel(page.request);
  const { storageKeys } = await workspaceStorageArgs(page, null);
  const init = await page.addInitScript(
    ({ key, chatId }) => {
      const window = {
        id: "history",
        type: "chat",
        cfg: { chatId, title: "Active" },
        x: 30,
        y: 30,
        w: 800,
        h: 700,
        z: 1,
        max: true,
      };
      globalThis.localStorage.setItem(key, JSON.stringify([window]));
    },
    { key: storageKeys.workspace, chatId: active },
  );
  await page.goto("/");
  await init.dispose();
  const frame = page.locator('[data-window-id="history"]');
  await expect(frame.getByRole("textbox", { name: "Chat message" })).toHaveText(initial.draft.text);
  await frame.getByText("Active revision").first().waitFor();
  await assertTheme(page, theme);
  const params = new URLSearchParams({ chatId: deleted, projectPath });
  const response = await page.request.get("/api/chats/messages?" + params.toString());
  check(response.status() === 404, "desktop-deleted-reopened");
  return frame;
}

async function rejectStale({ candidate, copy, fixture }) {
  const store = candidate.writer.createNodeUiStore(copy);
  try {
    const { initial, active } = fixture;
    const appended = snapshot(store, fixture);
    check(
      appended.messages.length === 4 &&
        appended.messages[2].content === initial.draft.text &&
        appended.messages[3].role === "assistant" &&
        appended.messages[3].content.includes("KEIKO_E2E_STREAM_OK"),
      "desktop-missing-append",
    );
    assertHistory(initial, {
      ...appended,
      draft: initial.draft,
      messages: appended.messages.slice(0, 2),
    });
    check(
      appended.draft.text === "" && appended.draft.revision > initial.draft.revision,
      "desktop-draft-not-sent",
    );
    store.createAssistantResponseVersion(initial.messages[1].id, "Edited after upgrade", 220);
    check(store.chatHistoryRevision(active) > initial.revision, "desktop-revision-unchanged");
    check(!store.readChatContinuityCheckpoint(active), "desktop-checkpoint-not-invalidated");
    check(
      !store.writeChatContinuityCheckpoint(active, initial.checkpoint.record, undefined),
      "desktop-stale-checkpoint-accepted",
    );
    await mustReject("desktop-history-changed", () =>
      assertHistory(initial, { ...initial, revision: store.chatHistoryRevision(active) }),
    );
    const [pending] = initial.pending;
    await mustReject("desktop-history-changed", () =>
      assertHistory(initial, { ...initial, pending: [pending, pending] }),
    );
  } finally {
    store.close();
  }
}

export async function historyUpgrade(options, withDesktop) {
  const upgraded = await prepareUpgrade(options);
  await withDesktop(options.artifact, "history", async ({ page, restart }) => {
    upgraded.verify();
    for (let i = 0; i < 2; i += 1) {
      await restart();
      upgraded.verify();
    }
    const frame = await openActive(page, upgraded.fixture, options.theme);
    await frame.getByRole("button", { name: "Send message" }).click();
    await frame.getByText(/KEIKO_E2E_STREAM_OK/u).waitFor();
    // The draft has its own debounced write. Wait for its durable tombstone
    // before tearing down the page that owns it.
    const path = "/api/chats/" + encodeURIComponent(upgraded.fixture.active) + "/draft";
    await expect
      .poll(
        async () => {
          const response = await page.request.get(path);
          check(response.ok(), "desktop-draft-read");
          const saved = await response.json();
          return saved.text === "" && saved.revision > upgraded.fixture.initial.draft.revision;
        },
        { timeout: 15000 },
      )
      .toBe(true);
  });
  await rejectStale(upgraded);
}
