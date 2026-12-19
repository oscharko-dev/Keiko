import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm } from "node:fs/promises";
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
    await checkPage(page);
  }
}

/** @param {Page} page @returns {Promise<void>} */
async function checkPage(page) {
  assert.deepEqual(
    await page
      .locator("[data-licon]")
      .evaluateAll((icons) =>
        icons
          .filter((icon) => !icon.querySelector("svg > *"))
          .map((el) => el.getAttribute("data-licon")),
      ),
    [],
  );
  const nav = page.getByRole("navigation", { name: "Product" });
  assert.equal(await nav.getByRole("link").count(), 4);
  if (page.viewportSize()?.width === 320) {
    await page.locator(".mast .brand").focus();
    for (const target of ["pods", "chat", "coding", "enterprise"]) {
      await page.keyboard.press("Tab");
      const link = nav.locator("a:focus");
      assert.ok((await link.getAttribute("href"))?.endsWith("#" + target));
    }
  }
  const failures = await page.evaluate(async () => {
    const result = await window.axe.run({
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] },
    });
    return result.violations.map((v) => [v.id, v.nodes.map((n) => n.target)]);
  });
  assert.deepEqual(failures, [], page.url());
}

/** @param {Page} page @returns {Promise<void>} */
async function checkLibrary(page) {
  const scheme = await page.locator("html").getAttribute("data-theme");
  const publication = JSON.parse(
    await readFile(join(import.meta.dirname, "publication.json"), "utf8"),
  );
  for (const name of ["docs", "blog", ...publication.posts]) {
    await page.goto("https://demo.test/product/" + name + ".html");
    await page.addScriptTag({
      path: createRequire(import.meta.url).resolve("axe-core/axe.min.js"),
    });
    assert.equal(await page.locator("html").getAttribute("data-theme"), scheme);
    for (const width of [1440, 320]) {
      await page.setViewportSize({ width, height: 800 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, name);
      await checkPage(page);
    }
    if (name === "docs") {
      const search = page.getByRole("searchbox");
      await search.fill("missingzzz");
      assert.match(await page.getByRole("status").innerText(), /No matching/u);
      await search.press("Escape");
      assert.equal(await page.locator(".chapters a:visible").count(), 8);
      await search.fill("proxy");
      await search.press("Enter");
      await page.waitForURL("**/docs.html#network");
      await page.locator("#network:focus").waitFor();
    }
  }
}

/** @param {Page} page @returns {Promise<void>} */
async function checkThemePaint(page) {
  // A complete style change must not briefly combine light ink with a light button.
  const switches = await page.evaluate(async () => {
    const theme = window.document.querySelector("#theme");
    if (!(theme instanceof window.HTMLButtonElement)) throw new Error("Missing theme control");
    const targets = Array.from(
      window.document.querySelectorAll(".install summary, .playback, .choices .c-btn"),
    );
    const read = () =>
      targets.map((el) => {
        const css = window.getComputedStyle(el);
        return [css.color, css.backgroundColor, css.borderTopColor].join("/");
      });
    const samples = [];
    for (let count = 0; count < 2; count++) {
      const previous = read();
      theme.click();
      const colors = new Set([read().join("|")]);
      const start = window.performance.now();
      do {
        await new Promise(window.requestAnimationFrame);
        colors.add(read().join("|"));
      } while (window.performance.now() - start < 200);
      samples.push({ changed: read().some((ink, i) => ink !== previous[i]), count: colors.size });
    }
    return { samples, controls: targets.length };
  });
  assert.equal(switches.controls, 9);
  for (const sample of switches.samples) {
    assert.ok(sample.changed);
    assert.equal(
      sample.count,
      1,
      "The installation, playback and approval controls must switch together",
    );
  }
}

/** @param {Page} page @returns {Promise<void>} */
async function checkScroll(page) {
  await page.setViewportSize({ width: 1440, height: 900 });
  const offset = async (/** @type {number} */ part) =>
    page.locator(".handoff").evaluate(async (el, part) => {
      const box = el.getBoundingClientRect();
      window.scrollBy(0, box.y + (box.height - window.innerHeight) * part);
      await new Promise((done) =>
        window.requestAnimationFrame(() => window.requestAnimationFrame(done)),
      );
      const line = el.querySelector(".trace");
      if (!line) throw new Error("Missing evidence connection");
      return Number.parseFloat(window.getComputedStyle(line).strokeDashoffset);
    }, part);
  const a = await offset(0.15);
  const b = await offset(0.55);
  const c = await offset(0.88);
  assert.ok(a > b && b > c, JSON.stringify({ a, b, c }));
  assert.ok(Math.abs((await offset(0.15)) - a) < 0.02);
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
  assert.equal(await page.locator(".workbench figcaption:focus").count(), 1);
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
    await checkLibrary(page);
    await page.close();
  }
  const page = await browser.newPage({ reducedMotion: "no-preference" });
  page.setDefaultTimeout(5000);
  page.on("pageerror", (error) => errors.push(error.message));
  await open(page, root);
  await checkThemePaint(page);
  await checkScroll(page);
  await checkPlayback(page);
  const added = page.locator(".diff code").last();
  assert.ok(
    await added.evaluate((el) => {
      const css = window.getComputedStyle(el);
      return css.backgroundColor !== "rgba(0, 0, 0, 0)";
    }),
    "The added line must stay highlighted when a cursor joins the diff.",
  );
  assert.deepEqual(errors, []);
});
