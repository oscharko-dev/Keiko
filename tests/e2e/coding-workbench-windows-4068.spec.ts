import { expect, test, type Page, type Response } from "@playwright/test";
import { installLiveCodingWorkbenchRuntime } from "./support/coding-workbench-live-runtime.js";
import { editorM11PairingFragment } from "./support/editor-m11-app-session.js";

// #4068: what a person meets in the Coding Workbench on Windows. Where the runtime names only a new
// Keiko-managed worktree as a location, the Workbench offers that location alone; a start Windows
// cannot confine (a drive, the user folder itself, Keiko's own data, a worktree drive other than
// Windows) names what to change instead of failing inside the runtime. The composer draft must also
// survive a reload against the real draft route, which had refused the Workbench's actual window id.

const WORK_IN = "Work in";

async function openWorkbenchLauncher(page: Page): Promise<void> {
  const launcher = page.getByRole("button", { name: "Coding Workbench", exact: true });
  await expect(launcher).toBeVisible();
  const heading = page.getByRole("heading", { name: "Coding Workbench", exact: true });
  // The launcher opens one more Workbench per click, so it is clicked only while none is open.
  await expect(async () => {
    if ((await heading.count()) === 0) await launcher.click();
    await expect(heading).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
}

test("offers only a new worktree where the runtime confines no checkout @smoke", async ({
  page,
}) => {
  const fixture = await installLiveCodingWorkbenchRuntime(page, {
    executionLocations: ["worktree"],
  });
  await fixture.open();

  const location = fixture.workbench.getByRole("combobox", { name: WORK_IN });
  await expect(location).toContainText("New local worktree");
  await expect(location).toBeDisabled();
  fixture.assertValidRequests();
});

test("keeps both work locations where the runtime names none @smoke", async ({ page }) => {
  const fixture = await installLiveCodingWorkbenchRuntime(page);
  await fixture.open();

  const location = fixture.workbench.getByRole("combobox", { name: WORK_IN });
  await expect(location).toBeEnabled();
  await location.click();
  const menu = page.getByRole("listbox", { name: WORK_IN });
  await expect(menu.getByRole("option", { name: "Local", exact: true })).toBeVisible();
  await expect(menu.getByRole("option", { name: "New local worktree", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  fixture.assertValidRequests();
});

for (const refusal of [
  {
    code: "CODING_RUNTIME_WORKSPACE_LOCATION_UNSUPPORTED",
    sentence:
      "Keiko does not run a coding task in a drive, your user folder itself or a folder of Keiko's own data",
  },
  {
    code: "CODING_RUNTIME_WORKSPACE_VOLUME_UNSUPPORTED",
    sentence:
      "An operator must set KEIKO_STATE_DIR to a folder inside your user folder on the Windows drive",
  },
] as const) {
  test(`names what to change when Windows refuses a start with ${refusal.code} @smoke`, async ({
    page,
  }) => {
    const fixture = await installLiveCodingWorkbenchRuntime(page, {
      executionLocations: ["worktree"],
      startRefusalCode: refusal.code,
    });
    // The draft store is shared with the other journeys of this server: typing starts only after
    // the window's own first draft read settled, so a stored draft cannot land over the typed text.
    const firstRead = page.waitForResponse((response) => isDraftResponse(response, "GET"));
    await fixture.open();
    expect((await firstRead).status()).toBe(200);
    const instructions = page.getByLabel("Task instructions");
    await instructions.fill("Investigate a failing test");
    await page.getByRole("button", { name: "Start coding run" }).click();

    await expect(fixture.workbench.getByText(refusal.sentence)).toBeVisible();
    await expect(fixture.workbench.getByText(refusal.sentence)).toContainText(refusal.code);
    // The refusal comes before any run exists, and the typed task is kept for the corrected start.
    await expect(fixture.workbench).toHaveAttribute("data-state", "idle");
    await expect(instructions).toHaveValue("Investigate a failing test");
    fixture.assertValidRequests();
  });
}

test("asks before a run works without the Windows sandbox and keeps the draft after a no @smoke", async ({
  page,
}) => {
  const fixture = await installLiveCodingWorkbenchRuntime(page);
  const answers: unknown[] = [];
  await page.route("**/api/coding-workbench/unprotected-choice", async (route) => {
    answers.push(route.request().postDataJSON());
    await route.fulfill({ json: { answered: true } });
  });
  // The server holds the start back until a yes arrived, and hands it to the runtime after that.
  await page.route("**/api/coding-workbench/runtime/runs", async (route) => {
    if (JSON.stringify(answers.at(-1) ?? null).includes("allow")) return route.fallback();
    return route.fulfill({
      status: 409,
      json: {
        error: { code: "CODING_RUNTIME_UNPROTECTED_CHOICE_REQUIRED", message: "Refused" },
        unprotectedReason: "blocked",
      },
    });
  });
  const firstRead = page.waitForResponse((response) => isDraftResponse(response, "GET"));
  await fixture.open();
  expect((await firstRead).status()).toBe(200);
  const instructions = page.getByLabel("Task instructions");
  await instructions.fill("Investigate a failing test");
  const start = page.getByRole("button", { name: "Start coding run" });
  const question = page.getByTestId("coding-runtime-unprotected-choice");

  await start.click();
  await expect(question).toBeInViewport({ ratio: 1 });
  await expect(fixture.workbench).toHaveAttribute("data-state", "idle");
  await question.getByRole("button", { name: "Don’t start" }).click();
  await expect(question).toBeHidden();
  await expect(fixture.workbench).toHaveAttribute("data-state", "idle");
  await expect(instructions).toHaveValue("Investigate a failing test");

  await start.click();
  await question.getByRole("button", { name: "Run without sandbox" }).click();
  await expect(question).toBeHidden();
  await expect(fixture.workbench).toHaveAttribute("data-state", "awaiting-approval");
  expect(answers).toEqual([
    { subject: "run", decision: "decline" },
    { subject: "run", decision: "allow" },
  ]);
  fixture.assertValidRequests();
});

test("restores the unsent task text after a reload through the real draft route @smoke", async ({
  page,
}, testInfo) => {
  // The draft persists in the run's state directory, so a repeated run finds the previous text
  // already restored. Typing that same text changes nothing and saves nothing; each repetition
  // therefore types its own text.
  const draft = `Investigate the flaky import (run ${String(testInfo.repeatEachIndex)}.${String(testInfo.retry)})`;
  const fixture = await installLiveCodingWorkbenchRuntime(page);
  // The draft store is shared with the other journeys of this server. Typing starts only after the
  // window's own first read settled, so a stored draft cannot land over the typed text.
  const firstRead = page.waitForResponse((response) => isDraftResponse(response, "GET"));
  await page.goto(`/${editorM11PairingFragment("coding-workbench-draft-4068")}`);
  await expect.poll(() => page.url()).not.toContain("keiko-app-session");
  await openWorkbenchLauncher(page);
  expect((await firstRead).status()).toBe(200);

  const instructions = page.getByLabel("Task instructions");
  const saved = page.waitForResponse((response) => isDraftResponse(response, "PUT"));
  await instructions.fill(draft);
  expect((await saved).status()).toBe(200);

  const restored = page.waitForResponse((response) => isDraftResponse(response, "GET"));
  await page.reload();
  expect((await restored).status()).toBe(200);
  await expect(instructions).toHaveValue(draft);
  // Leave no draft behind for the journeys that open the same window later.
  const cleared = page.waitForResponse((response) => isDraftResponse(response, "PUT"));
  await instructions.fill("");
  expect((await cleared).status()).toBe(200);
  fixture.assertValidRequests();
});

function isDraftResponse(response: Response, method: "GET" | "PUT"): boolean {
  return (
    response.request().method() === method &&
    new URL(response.url()).pathname.startsWith("/api/coding-workbench/drafts/")
  );
}
