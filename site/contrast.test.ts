import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type Page } from "@playwright/test";
import { exportSite, readPublication } from "./export.ts";

// Measure actual reading surfaces, including tinted examples hidden from assistive
// technology. Use the same sRGB conversion and contrast math as the app audit.
function renderedPairs(): { count: number; minimum: number; failures: string[] } {
  const cases: (ContrastPair & { name: string })[] = [];
  function add(el: Element, fg: string, min: number, surface: Element | null): void {
    const layers: string[] = [];
    for (let box = surface; box; box = box.parentElement) {
      const color = getComputedStyle(box).backgroundColor;
      if (color !== "rgba(0, 0, 0, 0)") layers.push(color);
    }
    const [bg, base] = layers;
    if (!bg) throw new Error("Missing page background");
    cases.push({ fg, bg, base, min, name: el.tagName + "." + el.className });
  }
  for (const el of document.querySelectorAll("body *")) {
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const css = getComputedStyle(el);
    const text = Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent?.trim());
    if (text) add(el, css.color, 7, el);
    if (el.matches("input[placeholder]")) {
      add(el, getComputedStyle(el, "::placeholder").color, 7, el);
    }
    if (el.matches("input[placeholder],.mast .repository,.copy-command button,.rule-choice")) {
      add(el, css.borderTopColor, 3, el.parentElement);
    }
    if (el.matches(":focus-visible") && css.outlineStyle !== "none") {
      add(el, css.outlineColor, 3, el.parentElement);
    }
  }
  const scores = window.KeikoA11y.measureBatch(cases);
  const failures = scores.flatMap((score, i) =>
    score.pass ? [] : [(cases[i]?.name ?? "Missing colour pair") + " " + score.min.toFixed(3)],
  );
  const texts = scores.filter((_, i) => cases[i]?.min === 7);
  return { count: texts.length, minimum: Math.min(...texts.map((item) => item.min)), failures };
}

async function measure(page: Page): Promise<number> {
  const { count, minimum, failures } = await page.evaluate(renderedPairs);
  assert.ok(count > 0, page.url());
  assert.deepEqual(failures, [], page.url());
  return minimum;
}

async function scenes(page: Page): Promise<number> {
  await page.locator(".install summary").hover();
  const minimum = await measure(page);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const steps = page.locator(".steps button");
  await steps.first().waitFor();
  const stops: number[] = [];
  for (const step of await steps.all()) {
    await step.press("Enter");
    await page.evaluate(() => new Promise((done) => window.requestAnimationFrame(done)));
    stops.push(await measure(page));
  }
  assert.equal(stops.length, 18);
  await page.emulateMedia({ reducedMotion: "reduce" });
  return Math.min(minimum, ...stops);
}

await test("both standard palettes keep rendered text at 7 to 1 across the publication", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "keiko-reading-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "preview");
  await exportSite(directory);
  const { posts } = await readPublication(import.meta.dirname);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const colorScheme of ["light", "dark"] as const) {
    const page = await browser.newPage({ colorScheme, reducedMotion: "reduce" });
    const results: number[] = [];
    for (const name of ["index", "docs", "blog", ...posts]) {
      await page.goto(pathToFileURL(join(directory, name + ".html")).href);
      await page.addScriptTag({
        path: join(import.meta.dirname, "../design-system/a11y-measure.js"),
      });
      await page.keyboard.press("Tab");
      for (const width of [390, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        results.push(await measure(page));
      }
      if (name === "index") {
        await page.locator(".install summary").press("Enter");
        results.push(await measure(page));
        await page.locator(".install summary").press("Enter");
        results.push(await scenes(page));
      }
    }
    t.diagnostic(colorScheme + " minimum text contrast " + Math.min(...results).toFixed(3));
    await page.close();
  }
});
