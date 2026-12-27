import { expect, type Locator, type Page } from "@playwright/test";

/**
 * Opens a Coding Workbench window unless one is there. The launcher opens one more Workbench per
 * click. It names the open ones as its description as soon as it took a click, while the window and
 * then its content appear only when their code has loaded. So the description decides whether to
 * click again: a click before hydration leaves none.
 */
export async function openOnlyWorkbench(page: Page, launcher: Locator): Promise<void> {
  const frame = page.locator('section[data-window-type="coding"]');
  await expect(launcher).toBeVisible();
  await expect(async () => {
    if ((await launcher.getAttribute("aria-describedby")) === null) await launcher.click();
    await expect(frame).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
}
