import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { chromium } from "@playwright/test";
import { exportSite } from "./export.js";

/** @typedef {import("@playwright/test").Page} Page */
/** @param {Page} page @param {string} directory @returns {Promise<void>} */
async function open(page, directory) {
  await page.route("**/*", (route) => {
    const url = new globalThis.URL(route.request().url());
    const file = resolve(directory, url.pathname.slice(1));
    assert.equal(url.origin, "https://demo.test");
    assert.ok(file.startsWith(directory + sep));
    return route.fulfill({ path: file });
  });
  await page.goto("https://demo.test/product/index.html");
  await page.evaluate(() => document.fonts.ready);
}

/** @param {Page} page @returns {Promise<void>} */
async function checkLayout(page) {
  await page.addScriptTag({ path: createRequire(import.meta.url).resolve("axe-core/axe.min.js") });
  for (const width of [320, 390, 650, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    assert.equal(await page.locator(".demo").count(), 6);
    assert.equal(await page.locator(".playback:visible").count(), 0);
    assert.equal(await page.evaluate(() => document.getAnimations().length), 0);
    const aligned = await page.locator(".c-composer-bar").evaluateAll((bars) =>
      bars.map((bar) => {
        const mic = bar.querySelector('[data-licon="mic"]')?.getBoundingClientRect();
        const send = bar.querySelector(".c-composer-send")?.getBoundingClientRect();
        return Boolean(
          mic &&
          send &&
          Math.abs(mic.y + mic.height / 2 - send.y - send.height / 2) < 1 &&
          Math.abs(bar.getBoundingClientRect().right - send.right) < 1,
        );
      }),
    );
    assert.deepEqual(aligned, [true, true], "Composer alignment at " + width);
    if (width !== 320 && width !== 1440) continue;
    const failures = await page.evaluate(async () => {
      const result = await window.axe.run({
        runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] },
      });
      return result.violations.map((v) => [v.id, v.nodes.map((n) => n.target)]);
    });
    assert.deepEqual(failures, []);
  }
}

/** @param {Page} page @param {string} selector @param {string} state @returns {Promise<void>} */
async function waitForPlayback(page, selector, state) {
  await page.waitForFunction(
    ({ selector, state }) => {
      const animations =
        window.document.querySelector(selector)?.getAnimations({ subtree: true }) ?? [];
      return animations.length > 0 && animations.every((effect) => effect.playState === state);
    },
    { selector, state },
  );
}

/** @param {Page} page @returns {Promise<void>} */
async function checkPlayback(page) {
  await page.mouse.move(1, 1);
  for (const name of ["workspace", "citations", "workbench", "indexing", "updates", "approval"]) {
    const selector = "." + name + " .scene";
    const scene = page.locator(selector);
    await scene.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await waitForPlayback(page, selector, "running");
    await scene.hover();
    await waitForPlayback(page, selector, "paused");
    await page.mouse.move(1, 1);
    await waitForPlayback(page, selector, "running");
    const button = page.locator("." + name + " .playback");
    await button.focus();
    await waitForPlayback(page, selector, "paused");
    await button.press("Enter");
    await page.keyboard.press("Tab");
    await waitForPlayback(page, selector, "paused");
    await button.press("Space");
    await waitForPlayback(page, selector, "running");
    await scene.evaluate((el) =>
      el.getAnimations({ subtree: true }).forEach((effect) => {
        effect.currentTime = 12500;
      }),
    );
    assert.equal(
      await scene.evaluate((el) =>
        Array.from(el.querySelectorAll("[data-show]:not([data-until])")).every(
          (n) => window.getComputedStyle(n).opacity === "1",
        ),
      ),
      true,
    );
  }
  await waitForPlayback(page, ".workspace .scene", "paused");
  await page.locator(".workbench .playback").press("Enter");
  await waitForPlayback(page, ".workbench .scene", "paused");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.waitForFunction(() => window.document.getAnimations().length === 0);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.locator(".workbench .playback").waitFor({ state: "visible" });
  assert.equal(await page.locator(".workbench [data-until]:visible").count(), 0);
  await page.locator(".workbench .playback").press("Space");
  await waitForPlayback(page, ".workbench .scene", "running");
  assert.equal(await page.locator(".updates .pointer:visible").count(), 0);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.waitForFunction(() => window.document.getAnimations().length === 0);
  assert.equal(await page.locator(".playback:visible").count(), 0);
  assert.equal(await page.locator(".draft [data-until]:visible").count(), 0);
}

test("Static export works at a subpath and loads only local files", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "keiko-site-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "product");
  await exportSite(directory);
  await assert.rejects(exportSite(directory), { code: "EEXIST" });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  /** @type {string[]} */
  const errors = [];
  for (const colorScheme of /** @type {const} */ (["light", "dark"])) {
    const page = await browser.newPage({ colorScheme, reducedMotion: "reduce" });
    page.on("pageerror", (error) => errors.push(error.message));
    page.setDefaultTimeout(5000);
    await open(page, root);
    assert.equal(await page.locator("html").getAttribute("data-theme"), colorScheme);
    await page.locator("summary").press("Enter");
    assert.match(
      await page.locator("pre:visible").innerText(),
      /npm install -g @oscharko-dev\/keiko/u,
    );
    await checkLayout(page);
    await page.locator("#theme").press("Enter");
    assert.notEqual(await page.locator("html").getAttribute("data-theme"), colorScheme);
    await page.close();
  }
  const page = await browser.newPage({ reducedMotion: "no-preference" });
  page.setDefaultTimeout(5000);
  page.on("pageerror", (error) => errors.push(error.message));
  await open(page, root);
  await checkPlayback(page);
  assert.deepEqual(errors, []);
});
