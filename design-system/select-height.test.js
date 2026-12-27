import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { chromiumTest as test } from "./test-engines.js";

test("select aligns with the neighbouring reference field", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(new globalThis.URL("controls.html", import.meta.url).href);
  await page.evaluate(() => document.fonts.ready);
  const fields = page.locator("#filter, #view-trigger, #refresh-trigger");
  const heights = await fields.evaluateAll((nodes) =>
    nodes.map((node) => node.getBoundingClientRect().height),
  );
  assert.equal(heights.length, 3);
  assert.deepEqual(heights, [heights[0], heights[0], heights[0]]);
});

test("the select boundary is distinguishable from its surrounding card", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const theme of ["light", "dark"]) {
    const page = await browser.newPage();
    await page.addInitScript((value) => localStorage.setItem("keiko-ds-theme", value), theme);
    await page.goto(new globalThis.URL("components.html", import.meta.url).href);
    await page.addScriptTag({
      path: fileURLToPath(new globalThis.URL("a11y-measure.js", import.meta.url)),
    });
    const ratio = await page.locator("#f3-trigger").evaluate((control) => {
      const card = control.closest(".card");
      if (!card) throw new Error("Missing field card");
      return window.KeikoA11y.measure({
        fg: getComputedStyle(control).borderTopColor,
        bg: getComputedStyle(card).backgroundColor,
        min: 3,
      }).min;
    });
    assert.ok(ratio >= 3, theme + " border contrast: " + ratio);
    await page.close();
  }
});
