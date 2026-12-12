import { workspaceStorageArgs } from "./support/workspace-storage.js";
import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installLiveCodingWorkbenchRuntime } from "./support/coding-workbench-live-runtime.js";

let fixtureRoot: string | null = null;

interface PaletteHitTest {
  readonly point: {
    readonly x: number;
    readonly y: number;
  };
  readonly topClass: string | null;
  readonly insidePalette: boolean;
  readonly insideRightRail: boolean;
}

async function seedFilesWindow(
  page: Page,
  geometry = { x: 96, y: 72, w: 620, h: 640 },
): Promise<void> {
  fixtureRoot = mkdtempSync(join(tmpdir(), "keiko-issue-1426-"));
  writeFileSync(join(fixtureRoot, "README.md"), "# Keiko overlay fixture\n", "utf8");

  await page.addInitScript(
    ({ argument: { root, geometry }, storageKeys }) => {
      window.localStorage.setItem(
        storageKeys.workspace,
        JSON.stringify([
          {
            id: "issue-1426-files",
            type: "files",
            ...geometry,
            z: 10,
            cfg: { root },
            max: false,
          },
        ]),
      );
      window.localStorage.removeItem(storageKeys.connections);
    },
    await workspaceStorageArgs(page, { root: fixtureRoot, geometry }),
  );
}

for (const viewport of [
  { width: 1280, height: 430 },
  { width: 390, height: 860 },
]) {
  test(`workspace canvas @smoke — the canvas fills its frame and window actions stay reachable at ${String(viewport.width)}px`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await seedFilesWindow(page, { x: 0, y: 0, w: 2000, h: 1600 });
    await page.goto("/");
    const frame = page.locator('[data-window-id="issue-1426-files"]');
    await expect(frame).toBeVisible();
    await expect(frame).toHaveAttribute("data-max", "false");
    // No window launcher; the workspace zoom sits in the header (owner decision 2026-11-30).
    await expect(page.getByRole("button", { name: "New window", exact: true })).toHaveCount(0);
    const header = page.locator("header");
    for (const name of ["Zoom out", "Fit workspace to windows", "Zoom in"]) {
      await expect(header.getByRole("button", { name, exact: true })).toBeVisible();
    }
    const canvas = page.getByRole("main", { name: "Workspace surface" });
    // Nothing below the canvas reserves room: it reaches the bottom edge of its bordered frame.
    const bottomGap = await canvas.evaluate((element) => {
      const host = element.parentElement;
      if (host === null) throw new Error("canvas has no frame");
      const inner =
        host.getBoundingClientRect().bottom - parseFloat(getComputedStyle(host).borderBottomWidth);
      return inner - element.getBoundingClientRect().bottom;
    });
    expect(Math.abs(bottomGap)).toBeLessThanOrEqual(1);
    const normalCanvasHeight = await canvas.evaluate((element) => element.clientHeight);
    await frame.locator("[data-window-header]").dblclick({ position: { x: 100, y: 20 } });
    await expect(frame).toHaveAttribute("data-max", "true");
    expect(await canvas.evaluate((element) => element.clientHeight)).toBe(normalCanvasHeight);
    const restore = frame.getByRole("button", { name: "Restore Files window", exact: true });
    // A maximized window remains usable while the workspace camera moves.
    await header.getByRole("button", { name: "Zoom in", exact: true }).click();
    const reset = header.getByRole("button", { name: "120% - reset", exact: true });
    await expect(reset).toBeVisible();
    await restore.click({ trial: true });
    await reset.click();
    await expect(header.getByRole("button", { name: "100% - reset", exact: true })).toBeVisible();
    await restore.click();
    await expect(frame).toHaveAttribute("data-max", "false");
    // Files opens from the left rail, right under New chat.
    await page.getByRole("button", { name: "Files", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await dialog.press("Escape");
    await expect(dialog).toBeHidden();
  });
}

// GEN-UI-A11Y-025 turned the right rail from a named <aside> landmark into a plain <div> layout
// spacer. The old `aside.rail.rail-right` selector kept matching nothing, which made the
// `insideRightRail` assertion below vacuously true: `closest()` on a selector no element can
// satisfy returns null whatever the palette actually overlaps. Selecting the rail by its class is
// what makes the negative a real one.
async function expectTriggerClearsRightRail(page: Page): Promise<void> {
  const rightRail = page.locator(".rail.rail-right");
  await expect(rightRail).toBeVisible();

  const trigger = page.getByRole("button", { name: /1 window/u });
  await expect(trigger).toBeVisible();

  const triggerBox = await trigger.boundingBox();
  const railBox = await rightRail.boundingBox();
  expect(triggerBox).not.toBeNull();
  expect(railBox).not.toBeNull();
  if (triggerBox === null || railBox === null) {
    throw new Error("expected footer trigger and right rail bounding boxes");
  }
  expect(triggerBox.x + triggerBox.width).toBeLessThanOrEqual(railBox.x - 4);
}

async function openWindowPalette(page: Page): Promise<void> {
  await page.getByRole("button", { name: /1 window/u }).click();
  const palette = page.locator(".ft-window-palette");
  await expect(palette).toBeVisible();
  await expect(page.locator(".ft-window-card")).toHaveCount(1);
}

async function edgeHitTest(page: Page, selector: string): Promise<PaletteHitTest> {
  return page.evaluate((targetSelector) => {
    const target = document.querySelector(targetSelector);
    if (!(target instanceof HTMLElement)) {
      throw new Error(`${targetSelector} not found`);
    }
    const rect = target.getBoundingClientRect();
    const x = Math.floor(rect.right - 4);
    const y = Math.floor(rect.top + rect.height / 2);
    const top = document.elementFromPoint(x, y);
    return {
      point: { x, y },
      topClass: top instanceof HTMLElement ? top.className : null,
      insidePalette:
        top instanceof Element && top.closest(".ft-window-palette, .ft-window-card") !== null,
      insideRightRail: top instanceof Element && top.closest(".rail.rail-right") !== null,
    };
  }, selector);
}

async function expectGatewaySetupClearsRailReserve(page: Page): Promise<void> {
  await page.evaluate(() => {
    document.documentElement.setAttribute("data-keiko-gateway-setup-open", "true");
  });
  await expect(page.locator(".rail.rail-right")).toBeHidden();

  const footerSpacing = await page.evaluate(() => {
    const footer = document.querySelector(".footer");
    if (!(footer instanceof HTMLElement)) {
      throw new Error("workspace footer not found");
    }
    const rootStyle = getComputedStyle(document.documentElement);
    const footerStyle = getComputedStyle(footer);
    return {
      space5: rootStyle.getPropertyValue("--space-5").trim(),
      paddingRight: footerStyle.paddingRight,
    };
  });
  expect(footerSpacing.paddingRight).toBe(footerSpacing.space5);
}

test("footer window palette clears the right rail and wins hit-testing at its edge", async ({
  page,
}) => {
  await seedFilesWindow(page);
  await page.goto("/");
  await expectTriggerClearsRightRail(page);
  await openWindowPalette(page);

  for (const hitTest of [
    await edgeHitTest(page, ".ft-window-palette"),
    await edgeHitTest(page, ".ft-window-card"),
  ]) {
    expect(hitTest.insidePalette, JSON.stringify(hitTest)).toBe(true);
    expect(hitTest.insideRightRail, JSON.stringify(hitTest)).toBe(false);
  }

  await expectGatewaySetupClearsRailReserve(page);
});

async function expectWorkbenchInsideCanvas(page: Page): Promise<void> {
  const frame = page.locator(".window").filter({
    has: page.locator('section[aria-label="Coding Workbench"][data-state]'),
  });
  await expect(frame).toHaveCount(1);
  await expect
    .poll(async () => {
      const [windowBox, canvasBox] = await Promise.all([
        frame.boundingBox(),
        page.locator("main.workspace").boundingBox(),
      ]);
      if (windowBox === null || canvasBox === null) throw new Error("Expected workspace geometry");
      return windowBox.y + windowBox.height - (canvasBox.y + canvasBox.height);
    })
    .toBeLessThanOrEqual(1);
}

test("workspace allocation @smoke — existing browser notice leaves new tool controls reachable", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const fixture = await installLiveCodingWorkbenchRuntime(page);
  await page.route("**/api/coding-workbench/app-session/browser", (route) =>
    route.fulfill({ json: { state: "unavailable" } }),
  );
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Connect browser", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Coding Workbench", exact: true }).click();
  await expect(fixture.workbench).toBeVisible();
  await expectWorkbenchInsideCanvas(page);
  await page.getByLabel("Task instructions").fill("Inspect the current project");
  await page.getByRole("button", { name: "Start coding run", exact: true }).click();
  await expect(fixture.workbench).toHaveAttribute("data-state", "awaiting-approval");
});

test("workspace allocation @smoke — late browser notice leaves fresh tool controls reachable", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const fixture = await installLiveCodingWorkbenchRuntime(page);
  let release = (): void => undefined;
  const inventoryGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/coding-workbench/app-session/browser", async (route) => {
    await inventoryGate;
    await route.fulfill({ json: { state: "unavailable" } });
  });
  try {
    await fixture.open();
    await expect(page.getByRole("button", { name: "Connect browser", exact: true })).toBeHidden();
    await expectWorkbenchInsideCanvas(page);
    release();
    await expect(page.getByRole("button", { name: "Connect browser", exact: true })).toBeVisible();
    await expectWorkbenchInsideCanvas(page);
    await page.getByLabel("Task instructions").fill("Inspect the current project");
    await page.getByRole("button", { name: "Start coding run", exact: true }).click();
    await expect(fixture.workbench).toHaveAttribute("data-state", "awaiting-approval");
  } finally {
    release();
  }
});

async function holdBrowserInventory(
  page: Page,
  failed: boolean,
): Promise<{ readonly held: Promise<void>; readonly release: () => void }> {
  let release = (): void => undefined;
  let observed = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const held = new Promise<void>((resolve) => {
    observed = resolve;
  });
  // The fixture browser is paired; the notice names a browser without a remembered connection.
  await page.route("**/api/coding-workbench/app-session/browser", async (route) => {
    observed();
    await gate;
    if (failed) await route.fulfill({ status: 503, json: { error: "unavailable" } });
    else await route.fulfill({ json: { state: "unavailable" } });
  });
  return { held, release };
}

async function pressWhileInventoryCompletes(
  page: Page,
  trigger: Locator,
  notice: Locator,
  release: () => void,
): Promise<void> {
  const before = await trigger.boundingBox();
  const headerBefore = await page.locator("header.header").boundingBox();
  const canvasBefore = await page.locator("main.workspace").boundingBox();
  const toolsBefore = await page.locator("header.header .hd-tools").boundingBox();
  if (before === null) throw new Error("Expected a visible navigation trigger");
  await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2);
  await page.mouse.down();
  try {
    release();
    await expect(notice).toBeVisible();
    expect.soft(await trigger.boundingBox()).toEqual(before);
    expect.soft(await page.locator("header.header").boundingBox()).toEqual(headerBefore);
    expect.soft(await page.locator("main.workspace").boundingBox()).toEqual(canvasBefore);
    expect.soft(await page.locator("header.header .hd-tools").boundingBox()).toEqual(toolsBefore);
  } finally {
    await page.mouse.up();
  }
}

for (const mode of [
  {
    locale: "en",
    width: 1280,
    height: 720,
    history: "Chat History",
    notice: "Connect this browser",
  },
  {
    locale: "de",
    width: 390,
    height: 860,
    history: "Chatverlauf",
    notice: "Diesen Browser verbinden",
  },
] as const) {
  for (const failed of [false, true]) {
    test(`navigation gesture survives browser notice ${mode.locale} ${failed ? "failed" : "unavailable"} @smoke`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: mode.width, height: mode.height });
      await page.addInitScript(
        ({ argument: locale }): void => {
          localStorage.setItem("keiko.locale", locale);
        },
        await workspaceStorageArgs(page, mode.locale),
      );
      const inventory = await holdBrowserInventory(page, failed);
      let authorityMutations = 0;
      page.on("request", (request) => {
        if (
          request.method() !== "GET" &&
          new URL(request.url()).pathname.startsWith("/api/coding-workbench/app-session/browser")
        )
          authorityMutations += 1;
      });
      try {
        await page.goto("/");
        await inventory.held;
        const history = page.getByRole("button", { name: mode.history, exact: true });
        const notice = page.getByRole("complementary", { name: mode.notice, exact: true });
        await expect(page.locator(".window")).toHaveCount(0);
        await pressWhileInventoryCompletes(page, history, notice, inventory.release);
        await expect(history).toHaveAttribute("aria-pressed", "true");
        await expect(page.locator(".window")).toHaveCount(1);
        expect(authorityMutations).toBe(0);
      } finally {
        inventory.release();
      }
    });
  }
}

test.afterEach(() => {
  if (fixtureRoot === null) return;
  rmSync(fixtureRoot, { recursive: true, force: true });
  fixtureRoot = null;
});
