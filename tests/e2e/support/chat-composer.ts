import { expect, type Locator, type Page, type Request, type Response } from "@playwright/test";

import { activateChatModel } from "./chat-model-activation.js";

// Opens a new chat composer the way a person does: Chat History, then New.
//
// Dev CI run 35438847738 lost the Chat History window's chunk to a WebKit network process crash:
// every request in flight failed without an error event, and the window waited on "Loading…" until
// the journey timed out. The product now reports such a stalled chunk and offers the reload that
// requests it fresh (WindowChunkFallback). This helper takes that product recovery once, as a person
// would; a chunk that stalls again after the reload still fails the journey.
export async function openChatComposer(page: Page): Promise<void> {
  // New requires a ready conversation model even before the first send.
  // A fresh worker must not depend on a different journey having activated it.
  await activateChatModel(page.request);
  await page.goto("/");
  await openChatComposerHere(page);
}

export async function openChatComposerHere(page: Page): Promise<void> {
  const chatHistory = page.getByRole("button", { name: "Chat History", exact: true });
  await chatHistory.click();
  const newChat = page
    .getByRole("region", { name: /^Chat History/u })
    .getByRole("button", { name: "New", exact: true });
  const reload = page.getByRole("button", { name: "Reload Keiko", exact: true });
  await expect(newChat.or(reload)).toBeVisible({ timeout: 30_000 });
  if (await reload.isVisible()) {
    await reload.click();
    // The reload restores the Chat History window the workspace persisted; that restore is part
    // of the recovery, so the helper never reopens (and thereby toggles) the window itself.
    // The actionable New button and composer below prove recovery. A document load event can
    // remain pending on unrelated resources even after those controls are ready.
  }
  await createAndObserveChat(page, newChat);
}

function createsChat(request: Request): boolean {
  return request.method() === "POST" && new URL(request.url()).pathname === "/api/desktop/chats";
}

// A missing input alone cannot distinguish a lost click, a failed creation and
// a missing view. Keep only the request outcome and window counts on failure.
async function createAndObserveChat(page: Page, button: Locator): Promise<void> {
  let creation = "not sent";
  const sent = (request: Request): void => {
    if (createsChat(request)) creation = "pending";
  };
  const failed = (request: Request): void => {
    if (createsChat(request)) creation = "transport failed";
  };
  const received = (response: Response): void => {
    if (createsChat(response.request())) creation = String(response.status());
  };
  page.on("request", sent);
  page.on("requestfailed", failed);
  page.on("response", received);
  const input = page.getByRole("textbox", { name: "Chat message" });
  try {
    await button.click();
    await expect(input.first()).toBeVisible();
  } catch (error) {
    const windows = await page
      .locator("[data-window-id]")
      .count()
      .catch(() => -1);
    const composers = await input.count().catch(() => -1);
    throw new Error(
      `Chat creation: ${creation}, windows: ${String(windows)}, composers: ${String(composers)}`,
      {
        cause: error,
      },
    );
  } finally {
    page.off("request", sent);
    page.off("requestfailed", failed);
    page.off("response", received);
  }
}

/** Check the live bar just above the old 400 px wrapping breakpoint. */
export async function expectComposerControlsToFit(bar: Locator): Promise<void> {
  await expect(bar).toBeVisible();
  await bar.evaluate((node) => {
    node.style.maxInlineSize = "480px";
  });
  await expect(bar).toHaveCSS("flex-wrap", "wrap");
  const context = bar.locator(":scope > .cmp-bar-model");
  const actions = bar.locator(":scope > .cmp-bar-main");
  await expect(context).toBeVisible();
  await expect(actions).toBeVisible();
  const bounds = await bar.evaluate((node) => {
    const rects = (selector: string): DOMRect[] =>
      [...node.querySelectorAll(selector)]
        .map((control) => control.getBoundingClientRect())
        .filter((rect) => rect.width > 0 && rect.height > 0);
    const frame = node.getBoundingClientRect();
    const left = rects(":scope > .cmp-bar-model button");
    const right = rects(":scope > .cmp-bar-main button");
    const fits = [...left, ...right].every(
      (rect) => rect.left >= frame.left - 1 && rect.right <= frame.right + 1,
    );
    const overlaps = left.some((a) =>
      right.some(
        (b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom,
      ),
    );
    return {
      width: frame.width,
      fits,
      overlaps,
      contextCount: left.length,
      actionCount: right.length,
    };
  });
  expect(bounds.width).toBeGreaterThan(400);
  expect(bounds.contextCount).toBeGreaterThan(1);
  expect(bounds.actionCount).toBeGreaterThan(0);
  expect(bounds.fits).toBe(true);
  expect(bounds.overlaps).toBe(false);
}
