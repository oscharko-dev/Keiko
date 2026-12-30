import { expect, test, type Locator, type Page } from "@playwright/test";
import { activeTaskFeed, paceWorkbenchActivity } from "./support/workbench-speed-stream.js";
import { FIXTURE_RUN_ID } from "./support/coding-workbench-live-runtime-fixtures.js";
import { installLiveCodingWorkbenchRuntime } from "./support/coding-workbench-live-runtime.js";

async function dropFirstWorkbenchLauncherClick(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const dropFirstClick = (event: MouseEvent): void => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest('button[aria-label="Coding Workbench"]') === null) return;
      document.removeEventListener("click", dropFirstClick, true);
      document.documentElement.dataset.e2eDroppedWorkbenchLauncherClick = "true";
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    document.addEventListener("click", dropFirstClick, true);
  });
}

test("stop, the note of the interrupted run, and a fresh retry follow server lifecycle truth @smoke", async ({
  page,
}) => {
  // Run 33404765910 observed a completed cold WebKit click with the toggle still closed. Drop that
  // first action deterministically so this journey proves the shared opener retries conditionally.
  await dropFirstWorkbenchLauncherClick(page);
  const fixture = await installLiveCodingWorkbenchRuntime(page, { initialState: "running" });
  await fixture.open();
  await expect(page.locator("html")).toHaveAttribute(
    "data-e2e-dropped-workbench-launcher-click",
    "true",
  );

  await page.getByRole("button", { name: "Stop run" }).click();
  await expect(fixture.workbench).toHaveAttribute("data-state", "recovery-required");
  await expect(page.getByText("The run was interrupted", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry as a fresh run" })).toBeVisible();
  await page.getByLabel("Task instructions").fill("Retry safely");
  await page.getByRole("button", { name: "Retry as a fresh run" }).click();
  await expect(fixture.workbench).toHaveAttribute("data-state", "running");
});

// #4698 review: a Retry inherits the Pods and servers its run started with, so a Retry the server
// refuses for them never sends the person to the Pods menu, which no longer affects a Retry. The
// task text stays for the new task the sentence points at. KEIKO_E2E_SCREENSHOT_DIR keeps the
// review screenshots.
test.describe("refused Retry", () => {
  test.use({ deviceScaleFactor: 2 });

  for (const refusal of [
    {
      code: "CODING_RUNTIME_JIRA_POD_UNAVAILABLE",
      sentence: "Restore it (Pods in Knowledge Pods, MCP servers in Settings) and retry",
      screenshot: "workbench-retry-refused-restore.png",
    },
    {
      code: "CODING_RUNTIME_RETRY_BINDING_CHANGED",
      sentence: "so this run cannot be retried. Start a new task to choose again.",
      screenshot: "workbench-retry-refused-new-task.png",
    },
  ] as const) {
    test(`names the next step when a Retry is refused with ${refusal.code}`, async ({ page }) => {
      const fixture = await installLiveCodingWorkbenchRuntime(page, {
        initialState: "running",
        retryRefusalCode: refusal.code,
      });
      await fixture.open();
      await page.getByRole("button", { name: "Stop run" }).click();
      const instructions = page.getByLabel("Task instructions");
      await instructions.fill("Retry safely");
      await page.getByRole("button", { name: "Retry as a fresh run" }).click();

      const notice = fixture.workbench.locator('output[data-tone="warning"]').filter({
        hasText: refusal.sentence,
      });
      await expect(notice).toBeVisible();
      await expect(notice).toContainText(refusal.code);
      await expect(notice).not.toContainText("Pods menu");
      await expect(fixture.workbench).toHaveAttribute("data-state", "recovery-required");
      await expect(instructions).toHaveValue("Retry safely");
      const directory = process.env.KEIKO_E2E_SCREENSHOT_DIR;
      if (directory !== undefined && directory !== "") {
        await fixture.workbench.screenshot({ path: `${directory}/${refusal.screenshot}` });
      }
      fixture.assertValidRequests();
    });
  }
});

test("autonomous closeout narrow viewport has no horizontal overflow @smoke", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 860 });
  const fixture = await installLiveCodingWorkbenchRuntime(page, {
    deploymentCeiling: "autonomous-delivery",
  });
  await fixture.open();

  // #2644 moved the mode control into Settings → Security. Full access is genuinely granted here:
  // the ceiling allows it, so nothing is capped and the Workbench must run at that authority.
  // #3494 moved the effective-mode fact into an information popover; reveal it before asserting.
  await fixture.requestMode(/Full access/u);
  await expect(fixture.autonomySettings.locator('[data-capped="true"]')).toHaveCount(0);
  await expect(page.getByRole("radio", { name: /Full access/u })).toBeChecked();
  await page.getByRole("button", { name: "Close Settings window" }).click();
  await fixture.openInformation();
  await expect(fixture.workbench.locator("[data-mode]")).toHaveAttribute(
    "data-mode",
    "autonomous-delivery",
  );
  // The popover overlaps the composer at 390px; close it so the Start click reaches the button.
  await fixture.closeInformation();
  await page.getByLabel("Task instructions").fill("Close out the autonomous run safely");
  await page.getByRole("button", { name: "Start coding run" }).click();
  await page.getByRole("button", { name: "Allow once" }).click();
  await expect(fixture.workbench).toHaveAttribute("data-state", "running");
  await page.getByRole("button", { name: "Stop run" }).click();
  await expect(fixture.workbench).toHaveAttribute("data-state", "recovery-required");

  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    ),
  ).toBe(false);
  expect(await fixture.workbench.evaluate((node) => node.scrollWidth > node.clientWidth + 1)).toBe(
    false,
  );
  await expect(page.getByRole("button", { name: "Retry as a fresh run" })).toBeVisible();
  fixture.assertValidRequests();
});

// Owner decision 2026-12-12 (slow MCP servers): a run's first prompt waits for the MCP servers the
// person selected to start, and the run says so calmly instead of "Waiting for the model".
// KEIKO_E2E_SCREENSHOT_DIR, when set, keeps the review screenshot of the notice.
test.describe("slow MCP servers", () => {
  test.use({ deviceScaleFactor: 2 });

  test("says calmly that the run waits for a selected MCP server to start @smoke", async ({
    page,
  }) => {
    const fixture = await installLiveCodingWorkbenchRuntime(page, {
      initialState: "running",
      startingMcpServerCount: 1,
    });
    const questionsRead = page.waitForResponse((response) =>
      new URL(response.url()).pathname.endsWith(`/runs/${FIXTURE_RUN_ID}/questions`),
    );
    await fixture.open();
    await expect(fixture.workbench).toHaveAttribute("data-state", "running");
    // The transcript's wait line says it, once and in place of the wait for the model.
    await expect(
      fixture.workbench.getByRole("log").getByText("Waiting for 1 MCP server to start"),
    ).toBeVisible();
    await expect(fixture.workbench.getByText(/Waiting for the model/u)).toHaveCount(0);
    // A calm fact, never an alert, also once the run's questions were read: it has none to show.
    expect((await questionsRead).ok()).toBe(true);
    await expect(fixture.workbench.getByTestId("coding-workbench-questions")).toHaveCount(0);
    await expect(fixture.workbench.getByRole("alert")).toHaveCount(0);
    const directory = process.env.KEIKO_E2E_SCREENSHOT_DIR;
    if (directory !== undefined && directory !== "") {
      await fixture.workbench.screenshot({ path: `${directory}/workbench-mcp-starting.png` });
    }
    fixture.assertValidRequests();
  });
});

// #4887: both model actions cross the Workbench's window boundary. Verify the destination
// in the existing Settings window, even when the person left a different pane open.
async function openModelsFromWorkbench(page: Page, action: Locator): Promise<Locator> {
  const settings = page.getByRole("region", { name: /^Settings/u });
  await expect(action).toBeVisible();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await settings.getByRole("button", { name: "Security", exact: true }).click();
  const models = settings.getByRole("button", { name: "Models", pressed: true, exact: true });
  await expect(models).toBeHidden();
  await settings.getByRole("button", { name: "Minimize Settings window" }).click();
  await expect(settings).toBeHidden();
  await action.click();
  await expect(models).toBeVisible();
  return settings;
}

test("Workbench setup opens Models for an unconfigured gateway @smoke", async ({ page }) => {
  const fixture = await installLiveCodingWorkbenchRuntime(page, {
    authStatus: "missing",
    modelBlocker: "missing-config",
  });
  await fixture.open();
  const hint = fixture.workbench.getByTestId("coding-workbench-setup-hint");
  await openModelsFromWorkbench(page, hint.getByRole("button", { name: "Set up a model" }));
  fixture.assertValidRequests();
});

test("Workbench opens Models for details of a failed model check @smoke", async ({ page }) => {
  const fixture = await installLiveCodingWorkbenchRuntime(page, {
    authStatus: "missing",
    modelBlocker: "conversation-not-ready",
  });
  await fixture.open();
  const notice = fixture.workbench.getByTestId("coding-workbench-model-activation-failed");
  const settings = await openModelsFromWorkbench(
    page,
    notice.getByRole("button", { name: "Details in Settings > Models" }),
  );
  await expect(settings.locator('li[data-model-row="e2e-chat-model"]')).toBeVisible();
  fixture.assertValidRequests();
});

test("the Workbench composer measures output from its running task", async ({ page }) => {
  const fixture = await installLiveCodingWorkbenchRuntime(page, { initialState: "running" });
  await page.addInitScript(paceWorkbenchActivity, activeTaskFeed(FIXTURE_RUN_ID));
  await fixture.open();
  const gauge = fixture.workbench.locator("[data-model-speed]");
  await expect(gauge).toBeVisible();
  await expect(gauge).toHaveAttribute("data-level", "slow", { timeout: 15_000 });
  await expect(gauge.getByRole("button")).toHaveAttribute(
    "aria-label",
    /Slow, about (2\.[5-9]|3(\.[0-5])?) tokens per second/u,
  );
  await expect(fixture.workbench).toHaveAttribute("data-state", "running");
  fixture.assertValidRequests();
});
