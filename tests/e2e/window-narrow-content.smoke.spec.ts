// Window content at the narrowest sizes the workspace allows (#4894).
//
// Two windows lost part of their text there: the Relationships inspector kept 80px beside a fixed
// 280px list and had to be scrolled sideways, and the Workspace Trust heading broke a German word in
// the middle. Only a real layout shows either, so this journey renders both windows at their minimum
// width with the longest shipped copy (German) and measures them.
//
// Tagged @smoke so every engine in the required browser lanes proves the layout.

import { expect, test, type Locator, type Page } from "@playwright/test";
import { workspaceStorageArgs } from "./support/workspace-storage.js";

async function openSeededWindow(page: Page, type: string, width: number): Promise<Locator> {
  const windows = [
    { id: "narrow-window", type, x: 80, y: 24, w: width, h: 520, z: 10, cfg: {}, max: false },
  ];
  await page.addInitScript(
    ({ argument, storageKeys }) => {
      window.localStorage.setItem("keiko.locale", "de");
      window.localStorage.setItem(storageKeys.workspace, JSON.stringify(argument));
      window.localStorage.removeItem(storageKeys.connections);
    },
    await workspaceStorageArgs(page, windows),
  );
  await page.goto("/");
  const frame = page.locator('.window[data-window-id="narrow-window"]');
  await expect(frame).toBeVisible({ timeout: 30_000 });
  return frame;
}

test("narrow Relationships window @smoke — neither pane is cut off sideways", async ({ page }) => {
  const frame = await openSeededWindow(page, "relationships", 360);
  await expect(frame.getByRole("button", { name: "Neue Relationship erstellen" })).toBeVisible();
  await expect(frame.getByText(/eine Beziehung aus der Liste/u)).toBeVisible();

  const cutOff = await frame.evaluate((node) =>
    [...node.querySelectorAll("div")]
      .filter((div) => /auto|scroll/u.test(getComputedStyle(div).overflowX))
      .filter((div) => div.scrollWidth > div.clientWidth + 1)
      .map((div) => `${String(div.scrollWidth)} of ${String(div.clientWidth)}`),
  );

  expect(cutOff).toEqual([]);
});

test("narrow Workspace Trust window @smoke — the heading keeps its word whole", async ({
  page,
}) => {
  const frame = await openSeededWindow(page, "workspaceTrust", 320);
  const heading = frame.locator("#workspace-trust-panel-title");
  await expect(heading).toHaveText("Arbeitsbereichsvertrauen");

  const lines = await heading.evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    return range.getClientRects().length;
  });

  expect(lines).toBe(1);
});
