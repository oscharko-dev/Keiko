import { expect, test } from "@playwright/test";
import { editorM11PairingFragment } from "./support/editor-m11-app-session.js";

test("loads the workspace after launcher pairing @smoke", async ({ browser, baseURL }) => {
  if (baseURL === undefined) throw new Error("Missing browser base URL.");
  const context = await browser.newContext({
    baseURL,
    storageState: { cookies: [], origins: [] },
    serviceWorkers: "block",
  });
  try {
    const page = await context.newPage();
    await page.goto("/");
    await expect(page.getByRole("button", { name: "Connect browser" })).toBeVisible();

    await page.goto(`/${editorM11PairingFragment("workspace-boot")}`);
    await expect(page.getByRole("button", { name: "Connect browser" })).toBeHidden();
    // The redeemed fragment opens the desktop itself, not a loading or failure surface.
    const navigation = page.getByRole("navigation", { name: "Primary workspace navigation" });
    await expect(navigation).toBeVisible();
    await expect(navigation.getByRole("button", { name: "New chat", exact: true })).toBeEnabled();
    await expect
      .poll(async () => (await page.request.get("/api/workspace/state")).status())
      .toBe(200);
    await expect(page).not.toHaveURL(/#keiko-app-session=/u);
  } finally {
    await context.close();
  }
});
