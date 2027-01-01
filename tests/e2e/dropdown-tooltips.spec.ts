import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { watchPageErrors } from "./support/editorWorkspace.js";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editorM11PairingFragment as launcherPairingFragment } from "./support/editor-m11-app-session.js";

const MUTATION_HEADERS = { "X-Keiko-CSRF": "1" };
const OVERFLOW_MODEL_ID =
  "e2e-long-model-identifier-for-overflow-tooltip-coverage-with-an-explicit-readable-suffix-2026-10-19";

function collectPageErrors(page: Page): () => void {
  const errors = watchPageErrors(page);
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  return () => {
    expect(errors).toEqual([]);
  };
}

function chatModel(id: string): Record<string, unknown> {
  return {
    id,
    kind: "chat",
    // #3182: a catalog entry may be chat-capable but unavailable for a conversation until
    // readiness succeeds. This mock models the ready provider contract used by this journey.
    conversationReady: true,
    contextWindow: 8192,
    maxOutputTokens: 1024,
    toolCalling: true,
    structuredOutput: true,
    streaming: true,
    supportsImageInput: false,
    supportsDocumentInput: true,
    workflowEligible: true,
    costClass: "low",
    latencyClass: "fast",
    throughputHint: "E2E dropdown tooltip fixture.",
    preferredUseCases: ["Dropdown tooltip regression"],
    knownLimitations: [],
  };
}

// A narrow composer hides the model's name, so the picker's accessible name carries it (#4883).
const MODEL_PICKER_NAME = /^(Models$|Chat model: )/u;

async function mockModelList(
  page: Page,
  modelIds: readonly string[] = [
    "e2e-chat-model",
    "gpt-3.5-turbo-0125",
    OVERFLOW_MODEL_ID,
    "gpt-4o-2024-08-06",
  ],
  onRequest?: () => void,
): Promise<void> {
  await page.route(
    (url) => url.pathname === "/api/models",
    async (route) => {
      expect(route.request().method()).toBe("GET");
      const params = new URL(route.request().url()).searchParams;
      expect(params.size).toBeLessThanOrEqual(1);
      for (const [key, value] of params) {
        expect(["refresh", "settleStartup"]).toContain(key);
        expect(value).toBe("1");
      }
      onRequest?.();
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          models: modelIds.map(chatModel),
        }),
      });
    },
  );
}

async function openChatModelDropdown(page: Page): Promise<void> {
  await page.goto(`/${launcherPairingFragment("dropdown-tooltips")}`);
  await runVisibleReadiness(page);
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  await page
    .getByRole("dialog", { name: "New Chat window" })
    .getByRole("button", { name: "Open Chat" })
    .click();
  const chatWindow = page.getByRole("region", { name: /Chat/u }).first();
  await expect(chatWindow).toBeVisible();

  const modelPicker = chatWindow.getByRole("combobox", { name: MODEL_PICKER_NAME });
  await expect(modelPicker).toBeVisible();
  await modelPicker.click();
}

async function createFreshChatWindow(page: Page): Promise<void> {
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  await page
    .getByRole("dialog", { name: "New Chat window" })
    .getByRole("button", { name: "Open Chat" })
    .click();
}

async function runVisibleReadiness(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Settings" }).click();
  const settings = page.getByRole("region", { name: /^Settings/u });
  await settings
    .getByRole("button", { name: /^(Activate|Check again)$/u })
    .first()
    .click();
  // The check's verdict: its chat answer passed (the ok item of the check list).
  const checks = settings.getByLabel("Verified capabilities").first();
  await expect(checks).toBeVisible({ timeout: 30_000 });
  await expect(
    checks.locator('[data-tone="ok"]').filter({ hasText: "Answers a chat" }),
  ).toBeVisible();
  await settings.getByRole("button", { name: "Close Settings window" }).click();
}

async function createProjectFixture(request: APIRequestContext): Promise<() => Promise<void>> {
  const projectPath = mkdtempSync(join(tmpdir(), "keiko-e2e-fresh-chat-"));
  mkdirSync(join(projectPath, "src"));
  const response = await request.post("/api/projects", {
    headers: MUTATION_HEADERS,
    data: { name: "Fresh Chat E2E", path: projectPath },
  });
  expect(response.status(), await response.text()).toBe(201);
  return async (): Promise<void> => {
    const removal = await request.delete("/api/projects", {
      params: { path: projectPath },
      headers: { ...MUTATION_HEADERS, "Content-Type": "application/json" },
    });
    expect(removal.status(), await removal.text()).toBe(204);
    rmSync(projectPath, { force: true, recursive: true });
  };
}

async function expectTooltipOffsetFromOption(page: Page, optionName: string): Promise<void> {
  const longOption = page.getByRole("option", { name: optionName });
  await expect(longOption).toBeVisible();
  await expect
    .poll(
      () =>
        longOption
          .locator(".ksel-option-label")
          .evaluate((label) => label.scrollWidth - label.clientWidth),
      { timeout: 2_500 },
    )
    .toBeGreaterThan(0);
  await longOption.hover({ position: { x: 6, y: 6 } });
  await expect(page.getByRole("tooltip")).toHaveText(optionName, { timeout: 2_500 });

  const tooltipBox = await page.getByRole("tooltip").boundingBox();
  const optionBox = await longOption.boundingBox();
  expect(tooltipBox).not.toBeNull();
  expect(optionBox).not.toBeNull();
  if (tooltipBox !== null && optionBox !== null) {
    const horizontalGap = tooltipBox.x - (optionBox.x + optionBox.width);
    const verticalGap = optionBox.y - (tooltipBox.y + tooltipBox.height);
    expect(horizontalGap).toBeGreaterThanOrEqual(6);
    expect(verticalGap).toBeGreaterThanOrEqual(4);
  }
}

test("model dropdown overflow tooltips appear from row hover and clear consistently", async ({
  page,
  request,
}) => {
  const assertNoPageErrors = collectPageErrors(page);
  const removeProjectFixture = await createProjectFixture(request);
  try {
    await mockModelList(page);
    await openChatModelDropdown(page);
    await expectTooltipOffsetFromOption(page, OVERFLOW_MODEL_ID);

    const shortOption = page.getByRole("option", { name: "gpt-4o-2024-08-06" });
    await shortOption.hover({ position: { x: 6, y: 6 } });
    await expect(page.getByRole("tooltip")).toBeHidden();

    await expectTooltipOffsetFromOption(page, OVERFLOW_MODEL_ID);

    await page.mouse.move(1, 1);
    await expect(page.getByRole("tooltip")).toBeHidden();
    assertNoPageErrors();
  } finally {
    await removeProjectFixture();
  }
});

test("fresh chats remain distinct and reopening a model picker refetches its catalog", async ({
  page,
  request,
}) => {
  const assertNoPageErrors = collectPageErrors(page);
  const removeProjectFixture = await createProjectFixture(request);
  let modelRequestCount = 0;
  await mockModelList(page, ["e2e-chat-model"], () => {
    modelRequestCount += 1;
  });

  try {
    await page.goto(`/${launcherPairingFragment("fresh-chat-catalog")}`);
    await expect.poll(() => modelRequestCount).toBeGreaterThan(0);
    await runVisibleReadiness(page);
    await createFreshChatWindow(page);
    await createFreshChatWindow(page);

    const chatWindows = page.getByRole("region", { name: /Chat/u });
    await expect(chatWindows).toHaveCount(2);
    const modelPicker = chatWindows.last().getByRole("combobox", { name: MODEL_PICKER_NAME });

    const requestsBeforeFirstOpen = modelRequestCount;
    await modelPicker.click();
    await expect.poll(() => modelRequestCount).toBeGreaterThan(requestsBeforeFirstOpen);
    await modelPicker.press("Escape");

    const requestsBeforeReopen = modelRequestCount;
    await modelPicker.click();
    await expect.poll(() => modelRequestCount).toBeGreaterThan(requestsBeforeReopen);
    await expect(page.getByRole("option", { name: "e2e-chat-model" })).toBeVisible();
    assertNoPageErrors();
  } finally {
    await removeProjectFixture();
  }
});
