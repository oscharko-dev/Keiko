// The rail launcher's outline is decoration (WCAG 1.4.11): the glyph and the count must carry it.
import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { chromiumTest as test } from "./test-engines.js";

const page = new globalThis.URL("components.html", import.meta.url).href;

test("launcher glyphs keep 3:1 against the rail and open launchers name their count", async () => {
  const browser = await chromium.launch();
  try {
    const tab = await browser.newPage({ reducedMotion: "reduce" });
    await tab.goto(page);
    for (const theme of ["dark", "light"]) {
      await tab.evaluate((name) => (document.documentElement.dataset.theme = name), theme);
      const launchers = await tab.locator(".c-rail [data-launcher]").evaluateAll((buttons) => {
        const canvas = document.createElement("canvas");
        const drawing = canvas.getContext("2d", { willReadFrequently: true });
        if (!drawing) throw new Error("Cannot read colours");
        const luminance = (/** @type {readonly string[]} */ ...layers) => {
          drawing.clearRect(0, 0, 1, 1);
          for (const layer of layers) {
            drawing.fillStyle = layer;
            drawing.fillRect(0, 0, 1, 1);
          }
          return Array.from(drawing.getImageData(0, 0, 1, 1).data.slice(0, 3))
            .map((byte) => byte / 255)
            .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
            .reduce((sum, v, i) => sum + v * ([0.2126, 0.7152, 0.0722][i] ?? 0), 0);
        };
        return buttons.map((button) => {
          const rail = button.closest(".c-rail");
          if (!rail) throw new Error("Launcher outside the rail");
          const ground = getComputedStyle(rail).backgroundColor;
          const a = luminance(ground, getComputedStyle(button).color);
          const b = luminance(ground);
          return {
            state: button.getAttribute("data-launcher"),
            count: button.getAttribute("data-count"),
            text: button.textContent?.trim(),
            contrast: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05),
          };
        });
      });
      assert.equal(launchers.length, 3);
      for (const launcher of launchers) {
        assert.ok(launcher.contrast >= 3, `${theme} ${launcher.state}: ${launcher.contrast}`);
        if (launcher.state !== "idle") assert.equal(launcher.text, launcher.count);
      }
    }
  } finally {
    await browser.close();
  }
});
