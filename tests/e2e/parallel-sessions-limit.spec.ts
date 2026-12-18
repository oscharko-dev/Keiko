import { expect, test, type Page } from "@playwright/test";
import { installLiveCodingWorkbenchRuntime } from "./support/coding-workbench-live-runtime.js";

// Owner decision 2026-12-12: up to five Chats and five Coding Workbenches are open at once. A sixth
// is refused with a notice that says why, lists the open windows and offers the way out. Every
// further Workbench is numbered and keeps its own slot; the first one stays "Coding Workbench".

const LIMIT = 5;
const SCREENSHOT_DIR = process.env.KEIKO_E2E_SCREENSHOT_DIR;
// Review screenshots are taken at the density a person sees them; the gate run keeps the default.
if (SCREENSHOT_DIR !== undefined) test.use({ deviceScaleFactor: 2 });

async function capture(page: Page, name: string): Promise<void> {
  if (SCREENSHOT_DIR === undefined) return;
  await page.screenshot({ path: `${SCREENSHOT_DIR}/${name}.png` });
}

test("opens up to five Coding Workbenches and explains the sixth @smoke", async ({ page }) => {
  const fixture = await installLiveCodingWorkbenchRuntime(page);
  await fixture.open();

  // The newest Workbench is in front, so its control is the one a person reaches.
  const another = page.getByRole("button", { name: "Open another Workbench" }).last();
  // The window frame names each Workbench; the first keeps its plain title, the rest are numbered.
  const frame = (title: string): ReturnType<Page["getByRole"]> =>
    page.getByRole("region", { name: new RegExp(`^${title}( — selected)?$`, "u") });
  for (let opened = 2; opened <= LIMIT; opened += 1) {
    await another.click();
    await expect(frame(`Coding Workbench ${String(opened)}`)).toBeVisible();
  }
  await expect(frame("Coding Workbench").first()).toBeVisible();
  await capture(page, "workbenches-five-open");

  await another.click();
  const notice = page.getByRole("alert").filter({ hasText: "5 Coding Workbenches are open" });
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("Close a workbench whose task is done");
  const list = notice.getByRole("list", { name: "Open windows of this kind" });
  await expect(list.getByRole("listitem")).toHaveCount(LIMIT);
  // A running task is never closed for the person: only "Show" is offered for a Workbench.
  await expect(
    notice.getByRole("button", { name: /^Close .* and open the new chat$/u }),
  ).toHaveCount(0);
  await capture(page, "workbench-limit-notice");

  await notice.getByRole("button", { name: "Show Coding Workbench 3" }).click();
  await expect(notice).toBeHidden();
  await expect(frame("Coding Workbench 3")).toBeVisible();
  await expect(page.getByRole("button", { name: "Open another Workbench" })).toHaveCount(LIMIT);
  fixture.assertValidRequests();
});

function primaryRail(page: Page): ReturnType<Page["getByRole"]> {
  return page.getByRole("navigation", { name: "Primary workspace navigation" });
}

// The two capped launchers sit close together (2026-12-18), so a count badge must never cover the
// other launcher or the other badge, and it must stay fully on screen at every count up to the limit.
interface Box {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

interface LauncherBoxes {
  readonly button: Box;
  readonly badge: Box | null;
}

function overlaps(a: Box, b: Box): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

async function expectRailBadgesClear(page: Page): Promise<void> {
  const launchers = primaryRail(page).locator("[data-launcher]");
  await expect(launchers).toHaveCount(2);
  const boxes = await launchers.evaluateAll((buttons): LauncherBoxes[] =>
    buttons.map((button) => {
      const box = (element: Element): Box => {
        const { left, top, right, bottom } = element.getBoundingClientRect();
        return { left, top, right, bottom };
      };
      const badge = button.parentElement?.querySelector("span[aria-hidden='true']");
      return {
        button: box(button),
        badge: badge === null || badge === undefined ? null : box(badge),
      };
    }),
  );
  const width = page.viewportSize()?.width ?? Number.POSITIVE_INFINITY;
  for (const [index, own] of boxes.entries()) {
    if (own.badge === null) continue;
    for (const [other, neighbour] of boxes.entries()) {
      if (other === index) continue;
      expect(overlaps(own.badge, neighbour.button)).toBe(false);
      if (neighbour.badge !== null) expect(overlaps(own.badge, neighbour.badge)).toBe(false);
    }
    expect(own.badge.left).toBeGreaterThanOrEqual(0);
    expect(own.badge.top).toBeGreaterThanOrEqual(0);
    expect(own.badge.right).toBeLessThanOrEqual(width);
  }
}

// Each rail state is captured in both themes: the badge must read in light and dark alike.
async function captureRail(page: Page, name: string): Promise<void> {
  if (SCREENSHOT_DIR === undefined) return;
  const rail = primaryRail(page);
  for (let pass = 0; pass < 2; pass += 1) {
    const toggle = rail.getByRole("button", { name: /^(Light|Dark) mode$/u });
    const next = (await toggle.getAttribute("aria-label")) ?? "";
    const current = next === "Light mode" ? "dark" : "light";
    await rail.screenshot({ path: `${SCREENSHOT_DIR}/${name}-${current}.png` });
    await toggle.click();
  }
}

test("counts open Workbenches on the rail launcher, next to New chat @smoke", async ({ page }) => {
  const fixture = await installLiveCodingWorkbenchRuntime(page);
  await page.goto("/");
  const rail = primaryRail(page);
  const launcher = rail.getByRole("button", { name: "Coding Workbench", exact: true });
  const newChat = rail.getByRole("button", { name: "New chat", exact: true });
  await expect(launcher).toBeVisible();
  // Chat and Workbench sit together, each opening one more per click; Files keeps its own look.
  await expect(newChat).toHaveAttribute("data-launcher", "chat");
  await expect(launcher).toHaveAttribute("data-launcher", "coding");
  await expect(launcher).not.toHaveAttribute("aria-describedby");
  await captureRail(page, "rail-0-open");

  // A click before hydration is ignored, so the first one is retried until the count shows.
  await expect(async () => {
    if ((await launcher.getAttribute("aria-describedby")) === null) await launcher.click();
    await expect(launcher).toHaveAccessibleDescription("1 of 5 Coding Workbenches open", {
      timeout: 2_000,
    });
  }).toPass({ timeout: 15_000 });
  await captureRail(page, "rail-1-open");
  await expectRailBadgesClear(page);

  for (let opened = 2; opened <= 3; opened += 1) {
    await launcher.click();
    await expect(launcher).toHaveAccessibleDescription(
      `${String(opened)} of 5 Coding Workbenches open`,
    );
  }
  await captureRail(page, "rail-3-open");
  await capture(page, "rail-3-open-workspace");

  for (let opened = 4; opened <= LIMIT; opened += 1) await launcher.click();
  await expect(launcher).toHaveAccessibleDescription(
    "5 of 5 Coding Workbenches open. Limit reached",
  );
  await expect(launcher).toHaveAttribute("data-full", "true");
  await captureRail(page, "rail-5-open");
  await expectRailBadgesClear(page);

  // Past the limit the launcher opens nothing and the notice explains why.
  await launcher.click();
  await expect(
    page.getByRole("alert").filter({ hasText: "5 Coding Workbenches are open" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Open another Workbench" })).toHaveCount(LIMIT);
  fixture.assertValidRequests();
});

async function openChat(page: Page): Promise<void> {
  await page.getByRole("button", { name: "New chat", exact: true }).first().click();
  const dialog = page.getByRole("dialog", { name: "New Chat window" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Open Chat" }).click();
  await expect(dialog).toBeHidden();
}

test("opens up to five chats and offers to close one for the sixth @smoke", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("button", { name: "New chat", exact: true }).first()).toBeVisible();
  const chats = page.getByRole("textbox", { name: "Chat message" });
  for (let opened = 1; opened <= LIMIT; opened += 1) {
    await openChat(page);
    await expect(chats).toHaveCount(opened);
  }
  await expect(
    primaryRail(page).getByRole("button", { name: "New chat", exact: true }),
  ).toHaveAccessibleDescription("5 of 5 chats open. Limit reached");
  await expectRailBadgesClear(page);
  await openChat(page);
  const notice = page.getByRole("alert").filter({ hasText: "5 chats are open" });
  await expect(notice).toBeVisible();
  await expect(notice.getByRole("listitem")).toHaveCount(LIMIT);
  await capture(page, "chat-limit-notice");

  await notice
    .getByRole("button", { name: /^Close .* and open the new chat$/u })
    .first()
    .click();
  await expect(notice).toBeHidden();
  await expect(chats).toHaveCount(LIMIT);
});
