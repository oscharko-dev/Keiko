import type { Page } from "@playwright/test";

import { isBenignWebKitResizeObserverDelivery } from "./editorWorkspace.js";

/**
 * Collects the errors a page throws, for journeys outside the editor. WebKit's deferred resize
 * delivery is left out, a notice the product does not report either
 * (`lib/benign-browser-error.ts`): a window that is laid out again while the workspace grows
 * reports it, and nothing failed.
 *
 * It stands in a file of its own because `editorWorkspace.ts` belongs to the editor's measurement:
 * a change there makes the recorded figures stale.
 */
export function watchPageErrors(page: Page): string[] {
  const errors: string[] = [];
  const browserName = page.context().browser()?.browserType().name();
  page.on("pageerror", (error) => {
    if (!isBenignWebKitResizeObserverDelivery(browserName, error)) errors.push(error.message);
  });
  return errors;
}
