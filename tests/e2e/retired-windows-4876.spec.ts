import { expect, test } from "@playwright/test";
import { workspaceStorageArgs } from "./support/workspace-storage.js";

const RETIRED = [
  "terminal",
  "runtime",
  "review",
  "project",
  "plugins",
  "browser",
  "commands",
  "containerStatus",
  "governedMerge",
  "automations",
  "mobile",
  "notifications",
  "resources",
];

test("keeps live windows when restoring layouts with retired windows @smoke", async ({ page }) => {
  await page.addInitScript(
    ({ argument: retired, storageKeys }) => {
      const bounds = { x: 70, y: 80, w: 420, h: 360, z: 1, cfg: {}, max: false };
      localStorage.setItem("keiko.locale", "en");
      localStorage.setItem(
        storageKeys.workspace,
        JSON.stringify([
          { ...bounds, type: "chatHistory", id: "history-4876" },
          ...retired.map((type) => ({ ...bounds, type, id: `retired-${type}` })),
        ]),
      );
    },
    await workspaceStorageArgs(page, RETIRED),
  );
  await page.goto("/");

  const restored = page.locator('[data-window-id="history-4876"]');
  await expect(restored).toBeVisible();
  await expect(page.locator('[data-window-id^="retired-"]')).toHaveCount(0);
  await expect(restored.getByRole("textbox", { name: "Search chat history" })).toBeVisible();
});

test("the command palette offers Coding History and no placeholder windows @smoke", async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem("keiko.locale", "en"));
  await page.goto("/");
  await expect(page.locator("main.workspace")).toBeVisible();
  await page.keyboard.press("ControlOrMeta+Shift+KeyP");
  const query = page.getByRole("combobox", { name: "Command query" });
  await expect(query).toBeVisible();
  const options = page.getByRole("listbox", { name: "Commands" });
  await expect(
    options.getByRole("option", { name: /Automations|Keiko Mobile|Notifications|Resources/u }),
  ).toHaveCount(0);
  await query.fill("Coding History");
  await expect(options.getByRole("option", { name: /Coding History/u })).toBeVisible();
  await query.press("Enter");
  await expect(page.getByRole("heading", { name: "Coding History", exact: true })).toBeVisible();
});
