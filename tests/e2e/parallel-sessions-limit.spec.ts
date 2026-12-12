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
