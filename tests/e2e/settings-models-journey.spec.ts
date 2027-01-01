import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { watchPageErrors } from "./support/editorWorkspace.js";
import { alternateModelCatalog, readinessFor } from "./support/settings-model-responses.js";
import { activateChatModel, E2E_CHAT_MODEL_ID } from "./support/chat-model-activation.js";

// The activation journeys exercise Settings > Models through the real stack (browser -> BFF -> gateway -> loopback provider,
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
  const errors = watchPageErrors(page);
  return () => {
    expect(errors).toEqual([]);
  };
}

let activeBefore: boolean | undefined;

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
  const settings = await openSettingsRegion(page);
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
  const restore = activeBefore;
  activeBefore = undefined;
  if (restore) await activateChatModel(request);
});

test("Settings > Models: activation, checks and deactivation reach the server @smoke", async ({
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

// These states depend on provider behaviour that the shared happy-path gateway cannot
// reproduce. Keep the responses local to this page, including every readiness mutation.
async function openSettingsRegion(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  return page.getByRole("region", { name: /^Settings/u });
}

test("Models retries a failed read and opens setup for an unconfigured gateway @smoke", async ({
  page,
}) => {
  // Wait for the shell's shared configuration read to settle before simulating a panel failure.
  const loading = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/config",
  );
  await page.goto("/");
  const response = await loading;
  expect(response.ok()).toBe(true);
  await response.finished();
  await expect(page.getByRole("button", { name: "Settings", exact: true })).toBeVisible();
  let failed = true;
  await page.route("**/api/config", async (route) => {
    if (failed)
      await route.fulfill({
        status: 503,
        json: { error: { code: "INTERNAL", message: "HTTP 503" } },
      });
    else await route.fulfill({ json: { config: null, configPresent: false } });
  });
  await page.route(MODEL_CATALOG, async (route) => {
    await route.fulfill({ json: { models: [] } });
  });
  const settings = await openSettingsRegion(page);
  await expect(settings.getByRole("alert")).toContainText("Could not load gateway settings");
  const hint = settings.getByTestId("models-connect-hint");
  await expect(hint).toHaveCount(0);
  failed = false;
  await settings.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(settings.getByRole("alert")).toHaveCount(0);
  await hint.getByRole("button", { name: "Connect gateway" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByRole("dialog").getByText("Replace model gateway settings")).toHaveCount(0);
});

const MODEL_CATALOG = /\/api\/models(?:\?.*)?$/u;
const [TOOL_MODEL, voice] = alternateModelCatalog().models;

test("Models opens audio setup for an unmapped output voice @smoke", async ({ page }) => {
  await page.route(MODEL_CATALOG, async (route) => {
    await route.fulfill({ json: { models: [TOOL_MODEL, voice] } });
  });
  const settings = await openModelSettings(page);
  await expect(settings.getByTestId("voice-elig-setup")).toHaveText("Needs setup");
  await settings.getByRole("button", { name: "Set up audio" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Replace model gateway settings")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

test("Models applies only the verified difference after explicit confirmation @smoke", async ({
  page,
}) => {
  const writes: unknown[] = [];
  await page.route(MODEL_CATALOG, async (route) => {
    await route.fulfill({
      json: { models: [{ ...TOOL_MODEL, toolCalling: writes.length === 0 }] },
    });
  });
  await page.route("**/api/gateway/readiness", async (route) => {
    await route.fulfill({
      json: {
        modelId: E2E_CHAT_MODEL_ID,
        checkedAt: "2026-08-02T08:00:00.000Z",
        overallStatus: "partial",
        probes: [
          { name: "chat", status: "passed", latencyMs: 12, evidence: "Chat succeeded." },
          {
            name: "tool_calling",
            status: "unsupported",
            latencyMs: 9,
            evidence: "Tool calls were rejected.",
            capabilityObservation: false,
          },
        ],
        verifiedCapabilities: {},
      },
    });
  });
  await page.route(`**/api/gateway/capabilities/${E2E_CHAT_MODEL_ID}`, async (route) => {
    expect(route.request().method()).toBe("PATCH");
    writes.push(route.request().postDataJSON());
    await route.fulfill({ json: { ok: true, model: { ...TOOL_MODEL, toolCalling: false } } });
  });
  const settings = await openModelSettings(page);
  const row = chatRow(settings);
  await row.getByRole("button", { name: "Activate" }).click();
  const note = row.getByTestId("capability-disagreements");
  await expect(note).toContainText(/Tools: configured yes; verified no/iu);
  const apply = note.getByRole("button", { name: "Apply verified values" });
  const confirm = page.getByRole("alertdialog", { name: "Apply verified model capabilities?" });
  await apply.click();
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toBeHidden();
  expect(writes).toEqual([]);
  await apply.click();
  await confirm.getByRole("button", { name: "Apply values" }).click();
  await expect(confirm).toBeHidden();
  await expect(note).toHaveCount(0);
  expect(writes).toEqual([{ fields: { toolCalling: false } }]);
});

test("Models applies the verified window only after confirmation @smoke", async ({ page }) => {
  const endpoint = `/api/gateway/capabilities/${encodeURIComponent(E2E_CHAT_MODEL_ID)}`;
  let catalog = alternateModelCatalog();
  const writes: unknown[] = [];
  await page.route(MODEL_CATALOG, (route) => route.fulfill({ json: catalog }));
  await page.route("**/api/gateway/readiness", async (route) => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().postDataJSON()).toMatchObject({
      modelId: E2E_CHAT_MODEL_ID,
      options: { includeDeepProbes: true },
    });
    await route.fulfill({ json: readinessFor(E2E_CHAT_MODEL_ID) });
  });
  await page.route(`**${endpoint}`, async (route) => {
    const body: unknown = route.request().postDataJSON();
    writes.push(body);
    if (route.request().method() !== "PATCH") {
      await route.fulfill({ status: 405 });
      return;
    }
    catalog = alternateModelCatalog({ contextWindow: 32_000 });
    await route.fulfill({ json: { ok: true, model: catalog.models[0] } });
  });

  const row = chatRow(await openModelSettings(page));
  const menu = await openRowMenu(page, row);
  await menu.getByRole("menuitem", { name: "Check thoroughly (takes longer)" }).click();
  const differences = row.getByTestId("capability-disagreements");
  await expect(differences).toContainText(/configured 4,096; verified 32,000/u);
  const apply = differences.getByRole("button", { name: "Apply verified values" });
  const dialog = page.getByRole("alertdialog", { name: "Apply verified model capabilities?" });
  await apply.click();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  expect(writes).toEqual([]);
  await apply.click();
  await dialog.getByRole("button", { name: "Apply values" }).click();
  await expect(dialog).toBeHidden();
  await expect(differences).toHaveCount(0);
  expect(writes).toEqual([{ fields: { contextWindow: 32_000 } }]);
});

// The other rows and the other words: a check that fails, the row of a search model, in German.
test("Models names a failed check and the search model's row in German @smoke", async ({
  page,
}) => {
  const [chat] = alternateModelCatalog().models;
  const embedding = { ...chat, id: "fixture-embedding", kind: "embedding" as const };
  await page.addInitScript(() => {
    window.localStorage.setItem("keiko.locale", "de");
  });
  await page.route(MODEL_CATALOG, (route) =>
    route.fulfill({ json: { models: [{ ...chat, conversationReady: false }, embedding] } }),
  );
  await page.route("**/api/gateway/readiness", (route) => {
    if (route.request().method() !== "POST") return route.continue();
    return route.fulfill({
      json: {
        modelId: E2E_CHAT_MODEL_ID,
        checkedAt: new Date().toISOString(),
        overallStatus: "failed",
        probes: [{ name: "chat", status: "failed", latencyMs: 12, evidence: "Checked locally" }],
        verifiedCapabilities: {},
      },
    });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Einstellungen", exact: true }).click();
  const settings = page.getByRole("region", { name: /^Einstellungen/u });
  const row = chatRow(settings);
  // The shared server may still hold an earlier verdict, and the button then says to check again.
  await row.getByRole("button", { name: /^(Aktivieren|Erneut prüfen)$/u }).click();
  await expect(row.getByTestId(`model-status-${E2E_CHAT_MODEL_ID}`)).toHaveText(
    /Prüfung fehlgeschlagen/u,
  );
  await expect(row).toContainText("Im Chat erst nutzbar, wenn eine Prüfung besteht.");
  const search = settings.locator(`li[data-model-row="${embedding.id}"]`);
  await expect(settings.getByRole("heading", { name: "Suche (Embedding)" })).toBeVisible();
  await expect(search.getByTestId(`model-status-${embedding.id}`)).toHaveText(
    /In Gebrauch|Bereit/u,
  );
});

// The journey above checks the narrow rows of the default window; a wide window puts them in one line.
test("Models keeps each row's action beside its name in a wide window @smoke", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.route(MODEL_CATALOG, (route) =>
    route.fulfill({ json: { models: [{ ...TOOL_MODEL, conversationReady: false }, voice] } }),
  );
  const settings = await openModelSettings(page);
  await settings.getByRole("button", { name: /full screen settings window/iu }).click();
  const row = chatRow(settings);
  const action = row.getByRole("button", { name: /^(Activate|Check again)$/u });
  await expect(action).toBeVisible();
  const listWidth = await row.evaluate((node) => node.parentElement?.getBoundingClientRect().width);
  expect(listWidth).toBeGreaterThan(640);
  const name = await row.locator("[data-row-name]").boundingBox();
  const button = await action.boundingBox();
  if (name === null || button === null) throw new Error("The row is not rendered");
  expect(button.x).toBeGreaterThan(name.x + name.width);
  expect(Math.abs(button.y + button.height / 2 - (name.y + name.height / 2))).toBeLessThan(
    button.height,
  );
});
