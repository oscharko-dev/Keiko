// Window arrangement regression smoke (#4756, #4587).
//
// Moving the browser to a smaller monitor, or dragging its edge, used to correct the workspace
// windows one by one: they slid to the new edge, shrank, overlapped, and stayed there after moving
// back. The arrangement belongs to the person, so a resize scales it as a whole. Frames in state do
// not prove this, because the camera and the stylesheet's small-screen caps decide what is painted:
// this journey measures the painted windows in the real workspace at every size.
//
// Tagged @smoke so every engine in the required browser lanes proves the layout.

import { expect, test, type Page } from "@playwright/test";
import { workspaceStorageArgs } from "./support/workspace-storage.js";

const START = { width: 1440, height: 900 };
const OTHER_SIZES = [
  { width: 1180, height: 680 },
  { width: 900, height: 600 },
  // Below the stylesheet's small-screen breakpoints, where windows also have a size cap.
  { width: 680, height: 820 },
  { width: 1000, height: 420 },
  { width: 1920, height: 1080 },
];
// Side by side with small gaps. No canvas is recorded, like a layout an earlier version saved.
const LAYOUT = [
  { id: "files", type: "files", x: 40, y: 30, w: 320, h: 520 },
  { id: "chatHistory", type: "chatHistory", x: 380, y: 30, w: 420, h: 640 },
  { id: "codingHistory", type: "codingHistory", x: 820, y: 110, w: 440, h: 560 },
];
// Window edges are rounded to whole pixels, and borders are painted on whole device pixels.
const TOLERANCE_PX = 2.5;
// WCAG 2.5.8, target size (minimum).
const MIN_TARGET_PX = 24;

/** Every edge as a share of the workspace. */
interface PaintedWindow {
  readonly id: string;
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

interface Arrangement {
  readonly width: number;
  readonly height: number;
  readonly windows: readonly PaintedWindow[];
}

async function paintedArrangement(page: Page): Promise<Arrangement> {
  return page.evaluate(() => {
    const workspace = document.querySelector("main.workspace");
    if (workspace === null) throw new Error("The workspace is not rendered");
    const host = workspace.getBoundingClientRect();
    const windows = [...workspace.querySelectorAll<HTMLElement>(".window[data-window-id]")]
      .map((element) => {
        const rect = element.getBoundingClientRect();
        return {
          id: element.dataset.windowId ?? "",
          left: (rect.left - host.left) / host.width,
          top: (rect.top - host.top) / host.height,
          right: (rect.right - host.left) / host.width,
          bottom: (rect.bottom - host.top) / host.height,
        };
      })
      .sort((a, b) => a.id.localeCompare(b.id));
    return { width: host.width, height: host.height, windows };
  });
}

/** The largest distance of any window edge from its place in the arrangement, in pixels. */
function largestDeviation(expected: Arrangement, actual: Arrangement): number {
  if (actual.windows.length !== expected.windows.length) return Number.POSITIVE_INFINITY;
  return Math.max(
    ...expected.windows.flatMap((window, index) => {
      const shown = actual.windows[index];
      if (shown?.id !== window.id) return [Number.POSITIVE_INFINITY];
      return [
        Math.abs(window.left - shown.left) * actual.width,
        Math.abs(window.right - shown.right) * actual.width,
        Math.abs(window.top - shown.top) * actual.height,
        Math.abs(window.bottom - shown.bottom) * actual.height,
      ];
    }),
  );
}

function overlappingPairs({ width, height, windows }: Arrangement): string[] {
  return windows.flatMap((a, index) =>
    windows.slice(index + 1).flatMap((b) => {
      const x = (Math.min(a.right, b.right) - Math.max(a.left, b.left)) * width;
      const y = (Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)) * height;
      return x > 1 && y > 1 ? [`${a.id} and ${b.id}`] : [];
    }),
  );
}

async function expectArrangement(page: Page, expected: Arrangement): Promise<void> {
  await expect
    .poll(async () => largestDeviation(expected, await paintedArrangement(page)))
    .toBeLessThanOrEqual(TOLERANCE_PX);
  expect(overlappingPairs(await paintedArrangement(page))).toEqual([]);
}

async function seedLayoutOnce(page: Page): Promise<void> {
  await page.addInitScript(
    ({ argument, storageKeys }) => {
      // The reload in this journey must read what the product saved, not the seed again.
      if (window.localStorage.getItem("e2e.arrangement-seeded") !== null) return;
      window.localStorage.setItem("e2e.arrangement-seeded", "1");
      window.localStorage.setItem(storageKeys.workspace, JSON.stringify(argument));
      window.localStorage.removeItem(storageKeys.connections);
      window.localStorage.removeItem(storageKeys.view);
    },
    await workspaceStorageArgs(
      page,
      LAYOUT.map((frame, index) => ({ ...frame, z: index + 1, cfg: {}, max: false })),
    ),
  );
}

test.use({ viewport: START });

test("window arrangement @smoke — resizing the browser scales the windows and never rearranges them", async ({
  page,
}) => {
  await seedLayoutOnce(page);
  const windows = page.locator("main.workspace .window[data-window-id]");
  await page.goto("/");
  await expect(windows).toHaveCount(LAYOUT.length);
  const arranged = await paintedArrangement(page);
  expect(overlappingPairs(arranged)).toEqual([]);

  for (const size of OTHER_SIZES)
    await test.step(`${String(size.width)} x ${String(size.height)}`, async () => {
      await page.setViewportSize(size);
      await expectArrangement(page, arranged);
    });

  await test.step("reload on a small screen", async () => {
    await page.setViewportSize({ width: 900, height: 600 });
    await expectArrangement(page, arranged);
    await page.reload();
    await expect(windows).toHaveCount(LAYOUT.length);
    await expectArrangement(page, arranged);
  });

  await test.step("a window maximized on a small screen keeps full-size controls", async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await expectArrangement(page, arranged);
    const history = page.locator('.window[data-window-id="codingHistory"]');
    const toggle = history.locator(".win-traffic-maximize");
    // From the keyboard: in the zoomed-out arrangement the pointer target is small.
    await toggle.focus();
    await page.keyboard.press("Enter");
    await expect(history).toHaveAttribute("data-max", "true");
    await expect
      .poll(async () => (await toggle.boundingBox())?.height ?? 0)
      .toBeGreaterThanOrEqual(MIN_TARGET_PX);
    await toggle.focus();
    await page.keyboard.press("Enter");
    await expect(history).toHaveAttribute("data-max", "false");
    await expectArrangement(page, arranged);
  });

  await test.step("back on the first screen every window is exactly where it was", async () => {
    await page.setViewportSize(START);
    await expect
      .poll(async () => largestDeviation(arranged, await paintedArrangement(page)))
      .toBeLessThan(0.5);
  });
});
