import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { activateChatModel, E2E_CHAT_MODEL_ID } from "./support/chat-model-activation.js";

// Settings > Models through the real stack (browser -> BFF -> gateway -> loopback provider,
// tests/e2e/support/model-mock-server.mjs), with no route mocks for the surface under test. The
// journey clicks every control of the page the way a person does and proves that each click
// reaches the server: Activate, Check again, the row menu (thorough check, copy report,
// Deactivate), Edit connection and the configured model roles (#4821). Design-agent rule 11.

const MUTATION_HEADERS = { "X-Keiko-CSRF": "1" };

// Only Chromium grants clipboard permissions; the other engines prove the copy step by its visible
// outcome alone.
test.use({
  viewport: { width: 1280, height: 900 },
  permissions: async ({ browserName }, use) => {
    await use(browserName === "chromium" ? ["clipboard-read", "clipboard-write"] : []);
  },
});
test.setTimeout(120_000);

function collectPageErrors(page: Page): () => void {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  return () => {
    expect(errors).toEqual([]);
  };
}

let activeBefore = false;

async function deactivateOnServer(request: APIRequestContext): Promise<void> {
  // A fresh journey starts from "Not active" whatever an earlier journey in this server did.
  await request.post("/api/gateway/readiness/deactivation", {
    headers: MUTATION_HEADERS,
    data: { modelId: E2E_CHAT_MODEL_ID },
  });
}

async function serverSaysActive(request: APIRequestContext): Promise<boolean> {
  const response = await request.get("/api/models");
  expect(response.ok()).toBe(true);
  const body = (await response.json()) as {
    readonly models: readonly { readonly id: string; readonly conversationReady?: boolean }[];
  };
  return body.models.find((model) => model.id === E2E_CHAT_MODEL_ID)?.conversationReady === true;
}

async function openModelSettings(page: Page): Promise<Locator> {
  await page.goto("/");
  await page.getByRole("button", { name: "Settings" }).click();
  const settings = page.getByRole("region", { name: /^Settings/u });
  await expect(settings.getByRole("heading", { name: "Connection" })).toBeVisible();
  return settings;
}

function chatRow(settings: Locator): Locator {
  return settings.locator(`li[data-model-row=${JSON.stringify(E2E_CHAT_MODEL_ID)}]`);
}

async function openRowMenu(page: Page, row: Locator): Promise<Locator> {
  await row.getByRole("button", { name: `More actions for ${E2E_CHAT_MODEL_ID}` }).click();
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  return menu;
}

// The suite shares one server: leave the model as the journey found it.
test.afterEach(async ({ request }): Promise<void> => {
  if (activeBefore) await activateChatModel(request);
});

test("Settings > Models: every control reaches the server and shows its result @smoke", async ({
  page,
  request,
  browserName,
}) => {
  const assertNoPageErrors = collectPageErrors(page);
  activeBefore = await serverSaysActive(request);
  await deactivateOnServer(request);
  const settings = await openModelSettings(page);

  // The Settings window opens at its default size: every row name stays readable in full.
  await expect(chatRow(settings)).toBeVisible();
  // The default window is narrower than the 40rem breakpoint, so the narrow layout is the one
  // this checks; if the default size ever grows, this line says so instead of passing quietly.
  const listWidth = await settings
    .locator("[data-model-row]")
    .first()
    .evaluate((row) => row.parentElement?.getBoundingClientRect().width ?? 0);
  expect(listWidth).toBeGreaterThan(0);
  expect(listWidth).toBeLessThan(640);
  const clipped = await settings
    .locator("[data-row-name]")
    .evaluateAll((names) =>
      names
        .filter((name) => name.scrollWidth > name.clientWidth + 1)
        .map((name) => name.textContent),
    );
  expect(await settings.locator("[data-row-name]").count()).toBeGreaterThan(3);
  expect(clipped).toEqual([]);

  // Connection: the gateway is reachable and Edit connection opens the setup dialog.
  await expect(settings.getByTestId("gateway-status")).toBeVisible();
  await settings.getByRole("button", { name: "Edit connection" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  // The chat default stays visible and retrieval has its own independent controls.
  await expect(settings.getByRole("heading", { name: "Model roles" })).toBeVisible();
  // No chat model is active yet, so the role names none.
  await expect(settings.getByTestId("model-role-chat")).toHaveText("Last used chat model");
  await expect(settings.getByRole("button", { name: /^Reranker: / })).toBeVisible();

  // Activate: the row's one action runs the check on the server.
  const row = chatRow(settings);
  await expect(row.getByTestId(`model-status-${E2E_CHAT_MODEL_ID}`)).toHaveText(/Not active/u);
  await row.getByRole("button", { name: "Activate" }).click();
  const checks = row.getByLabel("Verified capabilities");
  await expect(checks).toBeVisible({ timeout: 30_000 });
  await expect(
    checks.locator('[data-tone="ok"]').filter({ hasText: "Answers a chat" }),
  ).toBeVisible();
  await expect(row.getByTestId(`model-status-${E2E_CHAT_MODEL_ID}`)).toHaveText(/Active/u);
  await expect.poll(() => serverSaysActive(request)).toBe(true);
  // The model list the page reloads after the check names the model a new chat starts with.
  await expect(settings.getByTestId("model-role-chat")).toHaveText(E2E_CHAT_MODEL_ID);

  // Check again: a second check on the same row.
  await row.getByRole("button", { name: "Check again" }).click();
  await expect(checks).toBeVisible({ timeout: 30_000 });
  await expect(row.getByTestId(`model-status-${E2E_CHAT_MODEL_ID}`)).toHaveText(/Active/u);

  // Row menu: the thorough check runs, the report copies.
  let menu = await openRowMenu(page, row);
  await menu.getByRole("menuitem", { name: "Check thoroughly (takes longer)" }).click();
  await expect(checks).toBeVisible({ timeout: 60_000 });
  await expect(row.getByTestId(`model-status-${E2E_CHAT_MODEL_ID}`)).toHaveText(/Active/u);
  menu = await openRowMenu(page, row);
  await menu.getByRole("menuitem", { name: "Copy check report" }).click();
  if (browserName === "chromium") {
    await expect(settings.getByText("Check report copied.")).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toContain(E2E_CHAT_MODEL_ID);
  } else {
    await expect(
      settings.getByText(/^(Check report copied\.|The check report could not be copied\.)/u),
    ).toBeVisible();
  }

  // Deactivate: the server forgets the activation and the row offers Activate again.
  menu = await openRowMenu(page, row);
  await menu.getByRole("menuitem", { name: /^Deactivate/ }).click();
  await expect(row.getByTestId(`model-status-${E2E_CHAT_MODEL_ID}`)).toHaveText(/Not active/u);
  await expect(row.getByRole("button", { name: "Activate" })).toBeVisible();
  await expect.poll(() => serverSaysActive(request)).toBe(false);

  assertNoPageErrors();
});

// The Chat's setup hint is the other way into this page: with no active model a new chat names
// the step and its button opens Settings on the Models tab, where the model can be activated.
test("a new chat without an active model opens Settings > Models from its hint @smoke", async ({
  page,
  request,
}) => {
  const assertNoPageErrors = collectPageErrors(page);
  activeBefore = await serverSaysActive(request);
  await deactivateOnServer(request);
  await page.goto("/");
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  await page
    .getByRole("dialog", { name: "New Chat window" })
    .getByRole("button", { name: "Open Chat" })
    .click();
  const hint = page.getByTestId("chat-setup-hint");
  await expect(hint).toBeVisible();
  await hint.getByRole("button").first().click();
  const settings = page.getByRole("region", { name: /^Settings/u });
  await expect(settings.getByRole("heading", { name: "Models" })).toBeVisible();
  await chatRow(settings).getByRole("button", { name: "Activate" }).click();
  await expect.poll(() => serverSaysActive(request), { timeout: 30_000 }).toBe(true);
  assertNoPageErrors();
});
