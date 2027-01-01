import { expect, test } from "@playwright/test";

// Diagnosis only, not for dev: where does the typed query go before Enter?
test("diag palette query @diag", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("keiko.locale", "en");
    const log: string[] = [];
    (window as unknown as { __diag: string[] }).__diag = log;
    const ids = new WeakMap<Node, number>();
    let next = 0;
    const id = (node: Node): number => ids.get(node) ?? (ids.set(node, ++next), next);
    const describe = (target: EventTarget | null): string => {
      if (!(target instanceof HTMLElement)) return "other";
      const value = target instanceof HTMLInputElement ? ` value=${target.value}` : "";
      return `${target.tagName}#${String(id(target))}.${target.className}${value}`;
    };
    for (const type of ["focusin", "focusout", "beforeinput", "input", "keydown"]) {
      document.addEventListener(
        type,
        (event) => log.push(`${String(Math.round(performance.now()))} ${type} ${describe(event.target)}`),
        true,
      );
    }
    new MutationObserver((records) => {
      for (const record of records) {
        for (const [kind, nodes] of [
          ["added", record.addedNodes],
          ["removed", record.removedNodes],
        ] as const) {
          for (const node of nodes) {
            if (node instanceof Element && (node.matches(".cmdk-overlay") || node.querySelector(".cmdk-overlay"))) {
              log.push(`${String(Math.round(performance.now()))} palette ${kind}`);
            }
          }
        }
      }
    }).observe(document, { childList: true, subtree: true });
  });
  await page.goto("/");
  await expect(page.locator("main.workspace")).toBeVisible();
  const palette = page.getByRole("dialog", { name: "Commands" });
  await expect(async () => {
    if (!(await palette.isVisible())) await page.keyboard.press("ControlOrMeta+Shift+P");
    await expect(palette).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
  const query = palette.getByRole("combobox", { name: "Command query" });
  await expect(query).toBeFocused();
  await query.fill("Coding History");
  const afterFill = await query.inputValue();
  await page.waitForTimeout(50);
  const later = await query.inputValue();
  const diag = await page.evaluate(() => (window as unknown as { __diag: string[] }).__diag);
  expect({ afterFill, later }, diag.join("\n")).toEqual({
    afterFill: "Coding History",
    later: "Coding History",
  });
});
