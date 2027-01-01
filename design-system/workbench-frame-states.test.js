// The hover and focus specimens of the History button show what the real button does.
import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { chromiumTest as test } from "./test-engines.js";

const page = new globalThis.URL("coding-workbench-frame.html", import.meta.url).href;

test("the History specimens match the button under pointer and keyboard", async () => {
  const browser = await chromium.launch();
  try {
    const tab = await browser.newPage({ reducedMotion: "reduce" });
    await tab.goto(page);
    const real = tab.locator("#wf-mock .wf-head button.ghost");
    const specimen = (/** @type {string} */ state) =>
      tab.locator("#wf-ghost-states .wf-btn.ghost" + state);
    const paint = (/** @type {import("@playwright/test").Locator} */ locator) =>
      locator.evaluate((element) => {
        const style = getComputedStyle(element);
        return [style.backgroundColor, style.color, style.outlineStyle, style.outlineColor];
      });
    await real.hover();
    assert.deepEqual(await paint(specimen(".is-hover")), await paint(real));
    await tab.mouse.move(0, 0);
    await real.focus();
    await tab.keyboard.press("Shift+Tab");
    await tab.keyboard.press("Tab");
    assert.deepEqual(await paint(specimen(".is-focus")), await paint(real));
  } finally {
    await browser.close();
  }
});
