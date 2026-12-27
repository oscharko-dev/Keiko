import type { Page } from "@playwright/test";

/** Forward focus through all controls regardless of macOS WebKit's keyboard navigation setting. */
export async function allControlsTabKey(page: Page): Promise<"Tab" | "Alt+Tab"> {
  const context = page.context();
  if (process.platform !== "darwin" || context.browser()?.browserType().name() !== "webkit") {
    return "Tab";
  }

  // Detect the native behavior on a fresh document before taking any step in the app's focus order.
  const probe = await context.newPage();
  try {
    await probe.setContent('<button type="button">Control</button><input aria-label="Field">');
    await probe.keyboard.press("Tab");
    return (await probe.evaluate(() => document.activeElement?.tagName)) === "BUTTON"
      ? "Tab"
      : "Alt+Tab";
  } finally {
    await probe.close();
  }
}
