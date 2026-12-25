import { expect, test, type Locator, type Page } from "@playwright/test";

// The setup dialog reloaded Keiko before anyone could read what had not worked.
// First run and Settings, through the real stack against the loopback model provider, with no route
// mocks. Design-agent rule 11.

const MODEL_URL = process.env.KEIKO_E2E_GATEWAY_SETUP_MODEL_URL ?? "";
// The mock answers this name with 404, as a gateway that does not serve it.
const MISSING = "keiko-e2e-missing";

async function submitWithOneMissingModel(dialog: Locator): Promise<void> {
  await dialog.getByLabel(/base url/i).fill(MODEL_URL);
  await dialog.getByLabel(/api token/i).fill("e2e-token");
  await dialog.getByLabel(/deployment names/i).fill(`e2e-chat-model\n${MISSING}`);
  await dialog.getByRole("button", { name: /test & save/i }).click();
}

// With findings the dialog offers Continue instead of reloading by itself, and only Continue reloads.
async function readAndContinue(page: Page, dialog: Locator): Promise<void> {
  const next = dialog.getByRole("button", { name: "Continue" });
  await expect(next).toBeFocused({ timeout: 60_000 });
  await expect(dialog.getByRole("status")).toContainText(MISSING);
  const reloaded = page.waitForEvent("load");
  await next.click();
  await reloaded;
  await expect(page.getByRole("dialog")).toHaveCount(0);
}

test.describe.configure({ mode: "serial" });

test("first run: the findings stay until Continue", async ({ page }) => {
  await page.goto("/");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await submitWithOneMissingModel(dialog);
  await readAndContinue(page, dialog);
});

test("Settings, Edit connection: the findings stay until Continue", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("button", { name: "Edit connection" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByText("Replace model gateway settings").click();
  await submitWithOneMissingModel(dialog);
  await readAndContinue(page, dialog);
});
