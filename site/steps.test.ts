import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type Locator, type Page } from "@playwright/test";
import { exportSite } from "./export.ts";

async function checkStep(figure: Locator, index: number): Promise<void> {
  const button = figure.locator(".steps button").nth(index);
  assert.match(
    (await figure.locator(".playback").getAttribute("aria-label")) ?? "",
    /^Resume .+ demo$/u,
  );
  assert.equal(await button.getAttribute("aria-pressed"), "true");
  assert.equal(await figure.locator('.steps [aria-pressed="true"]').count(), 1);
  const description = await button.getAttribute("data-description");
  assert.ok(description?.trim());
  assert.equal(await figure.getByRole("status").textContent(), description);
  const position = Number(await button.getAttribute("data-time")) * 1000;
  assert.ok(position > 0);
  const paused = await figure.locator(".scene").evaluate((scene, time) => {
    const effects = scene.getAnimations({ subtree: true });
    return (
      effects.length > 0 &&
      effects.every(
        (effect) =>
          effect.playState === "paused" && Math.abs(Number(effect.currentTime) - time) < 1,
      )
    );
  }, position);
  assert.ok(paused, await button.innerText());
  if (await figure.locator(".decision").count()) {
    const opacity = await figure
      .locator(".request")
      .evaluateAll((requests) => requests.map((node) => getComputedStyle(node).opacity));
    assert.deepEqual(
      opacity,
      [
        ["0", "0"],
        ["1", "0"],
        ["0", "1"],
      ][index],
    );
  }
}

async function checkResume(figure: Locator): Promise<void> {
  assert.match(
    (await figure.locator(".playback").getAttribute("aria-label")) ?? "",
    /^Pause .+ demo$/u,
  );
  assert.equal(await figure.locator('.steps [aria-pressed="true"]').count(), 0);
  assert.equal(await figure.getByRole("status").textContent(), "");
  const scene = figure.locator(".scene");
  await scene.evaluate((element) => {
    element.scrollIntoView({ block: "center" });
  });
  await figure.page().waitForFunction(
    (node) => {
      const effects = node.getAnimations({ subtree: true });
      return effects.length > 0 && effects.every((effect) => effect.playState === "running");
    },
    await scene.elementHandle(),
  );
}

async function checkTouch(page: Page): Promise<void> {
  assert.equal(await page.locator(".steps button:visible").count(), 18);
  assert.equal(await page.locator(".approval .decision").count(), 1);
  const figures = await page.locator(".demo").all();
  assert.equal(figures.length, 6);
  for (const figure of figures) {
    const buttons = figure.locator(".steps button");
    assert.equal(await buttons.count(), 3);
    for (const index of [2, 0, 1, 2]) {
      await buttons.nth(index).tap();
      await checkStep(figure, index);
    }
    await figure.locator(".playback").tap();
    await checkResume(figure);
  }
}

async function checkKeyboard(page: Page): Promise<void> {
  const figure = page.locator(".workspace");
  const steps = figure.locator(".steps button");
  await steps.nth(1).press("Enter");
  await checkStep(figure, 1);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Space");
  await checkStep(figure, 2);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Space");
  await checkResume(figure);
  await steps.first().press("Space");
  await checkStep(figure, 0);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await figure.locator("figcaption:focus").waitFor();
  assert.equal(await figure.locator(".step-description").textContent(), "");
  assert.equal(await figure.locator('.steps [aria-pressed="true"]').count(), 0);
  assert.equal(await page.locator(".steps:visible, .playback:visible").count(), 0);
  assert.equal(await page.locator(".outcome:visible").count(), 6);
  await page.waitForFunction(() => document.getAnimations().length === 0);
}

async function checkMenu(page: Page): Promise<void> {
  const menu = page.locator(".sections");
  const links = menu.locator("nav a:visible");
  assert.equal(await links.count(), 0);
  await menu.locator("summary").press("Enter");
  await page.keyboard.press("Tab");
  assert.equal(await menu.locator("a:focus").getAttribute("href"), "#pods");
  await page.keyboard.press("Enter");
  await page.waitForURL("**/index.html#pods");
  assert.equal(await links.count(), 0);
  await page.keyboard.press("Tab");
  assert.equal(await page.locator("#pods :focus").count(), 1);
}

async function checkNativeMenu(page: Page): Promise<void> {
  const links = page.locator(".sections nav a:visible");
  const button = page.locator(".sections summary");
  await button.press("Enter");
  assert.equal(await links.count(), 4);
  assert.equal(await page.locator(".steps:visible, .playback:visible").count(), 0);
  assert.equal(await page.locator(".outcome:visible").count(), 6);
  await page.setViewportSize({ width: 320, height: 640 });
  await button.waitFor();
  await button.press("Enter");
  assert.equal(await links.count(), 0);
  await button.press("Space");
  assert.equal(await links.count(), 4);
  await button.press("Enter");
  await page.setViewportSize({ width: 1440, height: 900 });
  await button.press("Enter");
  assert.equal(await links.count(), 4);
  await links.first().press("Enter");
  await page.waitForURL("**/index.html#pods");
}

await test("mobile demos and the product menu work with touch, keyboard and native controls", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "keiko-steps-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = join(root, "preview");
  await exportSite(output);
  const home = pathToFileURL(join(output, "index.html")).href;
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    colorScheme: "dark",
    reducedMotion: "no-preference",
  });
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(home);
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  await t.test("all 18 touch targets seek, pause and resume", () => checkTouch(page));
  await t.test("keyboard playback and motion preference preserve focus", () => checkKeyboard(page));
  await t.test("activating a product link moves keyboard navigation to its section", () =>
    checkMenu(page),
  );
  assert.deepEqual(errors, []);
  const native = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    javaScriptEnabled: false,
  });
  native.setDefaultTimeout(5000);
  await native.goto(home);
  await t.test("desktop and compact menus without scripts survive resizing", () =>
    checkNativeMenu(native),
  );
});
