import type { Locator, Page } from "@playwright/test";

/**
 * Moves through a card with "Read on" until it offers the yes, as a person does: a card longer than
 * the window holds the yes until its end was in view.
 */
export async function readToEnd(card: Locator | Page, allow: Locator): Promise<void> {
  const readOn = card.getByRole("button", { name: "Read on" });
  // Every step moves on; the card ends within a bounded number of them.
  for (let step = 0; step < 40; step += 1) {
    if ((await allow.getAttribute("aria-disabled")) !== "true") return;
    await readOn.click();
    // The card measures after the scroll it just caused.
    await allow.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
    );
  }
}
