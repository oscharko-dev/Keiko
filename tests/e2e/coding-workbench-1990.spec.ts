import { expect, test } from "@playwright/test";
import { formatViolations, runAxe, seriousOrCritical } from "./support/axe.js";
import { installLiveCodingWorkbenchRuntime } from "./support/coding-workbench-live-runtime.js";
import { skipUnlessMemoriaVivaOffered } from "./support/memory-enablement.js";

test("opens a live Coding Workbench and starts a server-bound run @smoke", async ({ page }) => {
  const fixture = await installLiveCodingWorkbenchRuntime(page);
  await fixture.open();

  // #3494 moved the session context (task id · branch · health) and the effective-mode fact into
  // an information popover so the composer stays uncluttered before a task starts.
  await fixture.openInformation();
  // #3561 keeps secondary workspace facts in the popover's Details disclosure.
  await page
    .getByRole("dialog", { name: "Coding Workbench information" })
    .getByText("Details", { exact: true })
    .click();
  await expect(page.getByText("task-2257 · issue/2257-live-runtime · healthy")).toBeVisible();
  // #2386 changed the workbench default from full access to the supervised middle mode. #2644 moved
  // the selector into Settings, so the Workbench now reports the server-confirmed effective mode in
  // its session context bar instead of owning the control.
  await expect(fixture.workbench.locator("[data-mode]")).toHaveAttribute(
    "data-mode",
    "supervised-coding",
  );
  await expect(fixture.workbench.locator("[data-mode]")).toContainText("Supervised workspace");
  await fixture.closeInformation();
  await page.getByLabel("Task instructions").fill("Investigate a failing test");
  await page.getByRole("button", { name: "Start coding run" }).click();
  await expect(fixture.workbench).toHaveAttribute("data-state", "awaiting-approval");
});

test("live ready workbench has no serious axe violations at narrow width @smoke", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 860 });
  const fixture = await installLiveCodingWorkbenchRuntime(page);
  await fixture.open();

  expect(await fixture.workbench.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(
    true,
  );
  const violations = seriousOrCritical(
    await runAxe(page, 'section[aria-label="Coding Workbench"][data-state]'),
  );
  expect(violations.length, formatViolations(violations)).toBe(0);
});

// The connector menu lists the person's Knowledge Pods; only the ones switched on reach the start
// request, and a Pod that is still indexing cannot be switched on.
test("starts a Coding run with only the Knowledge Pods switched on @smoke", async ({ page }) => {
  // Pods are offered only where readiness says the runtime serves them (#4698 review).
  const fixture = await installLiveCodingWorkbenchRuntime(page, { podTools: true });
  await page.route("**/api/local-knowledge/capsules*", (route) =>
    route.fulfill({
      json: {
        capsules: [
          {
            id: "specs",
            displayName: "Product specs",
            lifecycleState: "ready",
            sourceCount: 4,
            knowledgePod: { readiness: "ready", deniedModelOperations: [] },
          },
          {
            id: "fresh",
            displayName: "Meeting notes",
            lifecycleState: "indexing",
            sourceCount: 1,
            knowledgePod: { readiness: "indexing", deniedModelOperations: [] },
          },
        ],
      },
    }),
  );
  await page.route("**/api/local-knowledge/capsule-sets*", (route) =>
    route.fulfill({
      json: {
        capsuleSets: [
          {
            id: "team",
            displayName: "Team handbook",
            capsuleCount: 2,
            knowledgePod: { readiness: "ready", deniedModelOperations: [] },
          },
        ],
      },
    }),
  );
  // The other connector sources answer empty, so the menu shows only the Knowledge Pod rows.
  await page.route("**/api/mcp/servers", (route) =>
    route.fulfill({ json: { revision: "0", servers: [] } }),
  );
  await page.route("**/api/github-connectors/pods", (route) =>
    route.fulfill({ json: { pods: [] } }),
  );
  await fixture.open();

  await fixture.workbench.getByRole("button", { name: /^Connectors(?::|$)/u }).click();
  const panel = page.getByRole("region", { name: "Connectors", exact: true });
  const pods = panel.getByRole("region", { name: "Knowledge Pods", exact: true });
  await expect(pods.getByRole("switch", { name: /Meeting notes/u })).toBeDisabled();
  await pods.getByRole("switch", { name: /Product specs/u }).click();
  await expect(pods.getByRole("switch", { name: /Product specs/u })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  const violations = seriousOrCritical(await runAxe(page, '[aria-label="Connectors"]'));
  expect(violations.length, formatViolations(violations)).toBe(0);
  await page.screenshot({ path: test.info().outputPath("knowledge-pods-menu.png") });
  await page.keyboard.press("Escape");

  const start = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/coding-workbench/runtime/runs",
  );
  await page.getByLabel("Task instructions").fill("Summarize the product specs");
  await page.getByRole("button", { name: "Start coding run" }).click();
  expect((await start).postDataJSON()).toMatchObject({
    knowledgeScopes: [{ kind: "capsule", capsuleId: "specs" }],
  });
  await expect(fixture.workbench).toHaveAttribute("data-state", "awaiting-approval");
  fixture.assertValidRequests();
});

// A run lists the MemoriaViva memories it used, at the start or asked during the run, so the
// person can see what shaped the work and correct it in MemoriaViva.
test("shows which memories a Coding run used @smoke", async ({ page }) => {
  skipUnlessMemoriaVivaOffered();
  const fixture = await installLiveCodingWorkbenchRuntime(page);
  await page.route("**/api/coding-workbench/runtime/runs/*/memories", (route) =>
    route.fulfill({
      json: {
        session: "active",
        memories: [
          {
            memoryId: "mem-1",
            bodyExcerpt: "This repository runs its tests with npm test, never with yarn.",
            via: "start",
          },
          {
            memoryId: "mem-2",
            bodyExcerpt: "Pull requests target the dev branch.",
            via: "recall",
          },
        ],
      },
    }),
  );
  await fixture.open();
  await page.getByLabel("Task instructions").fill("Fix the failing test");
  await page.getByRole("button", { name: "Start coding run" }).click();
  await expect(fixture.workbench).toHaveAttribute("data-state", "awaiting-approval");

  const summary = fixture.workbench.getByText("Memories used (2)", { exact: true });
  const bounds = await summary.boundingBox();
  expect(bounds?.height).toBeGreaterThanOrEqual(24);
  await summary.click();
  const list = fixture.workbench.getByRole("list", { name: "Memories used (2)" });
  await expect(list.getByRole("listitem")).toHaveCount(2);
  await expect(list).toContainText("Asked during the run");
  const violations = seriousOrCritical(
    await runAxe(page, 'section[aria-label="Coding Workbench"][data-state]'),
  );
  expect(violations.length, formatViolations(violations)).toBe(0);
  await page.screenshot({ path: test.info().outputPath("run-memories.png") });
  fixture.assertValidRequests();
});
