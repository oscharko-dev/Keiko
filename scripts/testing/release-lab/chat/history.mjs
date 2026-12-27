import { expect } from "@playwright/test";
import { workspaceStorageArgs } from "../../../lib/workspace-storage-fixture.mjs";

async function showHistory(page) {
  const { storageKeys } = await workspaceStorageArgs(page, null);
  const seed = await page.addInitScript((key) => {
    const layout = [
      {
        id: "history",
        type: "chatHistory",
        x: 40,
        y: 48,
        w: 880,
        h: 754,
        z: 10,
        cfg: {},
        max: false,
      },
    ];
    globalThis.localStorage.setItem(key, JSON.stringify(layout));
  }, storageKeys.workspace);
  try {
    await page.goto("/");
  } finally {
    await seed.dispose();
  }
  return page.getByRole("region", { name: /^Chat History/u });
}

export async function purgeChat(page, title, beforeConfirm) {
  const history = await showHistory(page);
  await history.getByRole("textbox", { name: "Search chat history" }).fill(title);
  const select = history.getByRole("checkbox", { name: "Select " + title, exact: true });
  const remove = history.getByRole("button", { name: "Delete selected (1)", exact: true });
  await select.check();
  await remove.click();
  await expect(select).toHaveCount(0);
  await history.getByRole("tab", { name: /^Deleted/u }).click();
  await select.check();
  await remove.click();
  const confirm = page.getByRole("button", { name: "Delete permanently", exact: true });
  await expect(confirm).toBeVisible();
  await beforeConfirm();
  await confirm.click();
  await expect(select).toHaveCount(0);
}
