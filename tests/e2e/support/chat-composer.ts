import {
  expect,
  test,
  type Locator,
  type Page,
  type Request,
  type Response,
} from "@playwright/test";

// Opens a new chat composer the way a person does: Chat History, then New.
//
// Dev CI run 35438847738 lost the Chat History window's chunk to a WebKit network process crash:
// every request in flight failed without an error event, and the window waited on "Loading…" until
// the journey timed out. The product now reports such a stalled chunk and offers the reload that
// requests it fresh (WindowChunkFallback). This helper takes that product recovery once, as a person
// would; a chunk that stalls again after the reload still fails the journey.
// The lab scripts load this file in plain Node: keep it free of relative runtime imports.
export async function openChatComposer(page: Page): Promise<void> {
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

/** The entries of the composer's plus menu that a journey opens (ComposerBar.tsx). */
export type ComposerEntry = "attach" | "skill" | "connectors" | "place" | "queue" | "pause";

/** Opens the plus menu of the composer in `scope` and presses one of its entries. */
export async function pressComposerEntry(
  scope: Locator,
  entry: ComposerEntry,
  press: (control: Locator) => Promise<void> = (control) => control.click(),
): Promise<void> {
  const plus = scope.locator("[data-composer-plus]").last();
  if ((await plus.getAttribute("aria-expanded")) !== "true") await press(plus);
  await press(plus.page().locator(`[data-composer-entry="${entry}"]`));
}

/** Opens the connectors' panel, which the plus menu does at every width of the row. */
export async function openComposerConnectors(
  scope: Locator,
  press?: (control: Locator) => Promise<void>,
): Promise<Locator> {
  await pressComposerEntry(scope, "connectors", press);
  const panel = composerConnectors(scope.page());
  await expect(panel).toBeVisible();
  return panel;
}

/** The connectors' panel stands in the document's body, outside the window that opened it. */
export function composerConnectors(page: Page): Locator {
  return page.getByRole("region", { name: /^(?:Connectors|Konnektoren)$/u });
}

export async function closeComposerConnectors(page: Page): Promise<void> {
  const panel = composerConnectors(page);
  if (await panel.isVisible()) await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
}

/** The composer keeps its controls in ONE row, none over another (components.html#composer). */
export async function expectComposerControlsToFit(bar: Locator): Promise<void> {
  await expect(bar).toBeVisible();
  await bar.evaluate((node) => {
    node.style.maxInlineSize = "480px";
  });
  await expect(async () => {
    const facts = await bar.evaluate((node) => {
      const frame = node.getBoundingClientRect();
      const boxes = [...node.querySelectorAll("button")]
        .map((control) => control.getBoundingClientRect())
        .filter((box) => box.width > 0 && box.height > 0);
      const centre = (box: DOMRect): number => (box.top + box.bottom) / 2;
      return {
        wide: frame.width > 400,
        controls: boxes.length > 3,
        oneRow: boxes.every((box) => Math.abs(centre(box) - centre(boxes[0] ?? box)) <= 2),
        inside: boxes.every((box) => box.left >= frame.left - 1 && box.right <= frame.right + 1),
        apart: boxes.every((a, i) =>
          boxes.slice(i + 1).every((b) => a.right <= b.left + 1 || b.right <= a.left + 1),
        ),
      };
    });
    expect(facts).toEqual({ wide: true, controls: true, oneRow: true, inside: true, apart: true });
  }).toPass({ timeout: 5_000 });
}

/** Measure the icon box, independent of the shape of the strokes inside it. */
export async function expectCentredButtonIcons(page: Page, required?: Locator): Promise<void> {
  const measured = await (required ?? page.locator("body")).evaluate(async (wanted) => {
    await document.fonts.ready;
    const buttons = document.querySelectorAll<HTMLElement>('button, [role="button"]');
    return [...buttons].flatMap((button, index) => {
      const icons = [...button.querySelectorAll("svg, img")].filter(
        (icon) =>
          icon.checkVisibility({ visibilityProperty: true }) &&
          icon.closest('button, [role="button"]') === button,
      );
      const icon = icons[0];
      if (!icon || icons.length !== 1 || button.innerText.trim() !== "") return [];
      const box = button.getBoundingClientRect();
      const glyph = icon.getBoundingClientRect();
      const dx = (glyph.left + glyph.right - box.left - box.right) / 2;
      const dy = (glyph.top + glyph.bottom - box.top - box.bottom) / 2;
      return [{ index, control: button.className, dx, dy, required: button === wanted }];
    });
  });
  if (required !== undefined) expect(measured.some((icon) => icon.required)).toBe(true);
  await test.info().attach("icon-centres", {
    body: JSON.stringify(measured),
    contentType: "application/json",
  });
  expect
    .soft(measured.filter(({ dx, dy }) => Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5))
    .toEqual([]);
}
