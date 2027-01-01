import assert from "node:assert/strict";
import { chromium, webkit } from "@playwright/test";
import { chromiumTest as test, webkitTest } from "./test-engines.js";

test("reference comparisons reflow without squeezing their labels or losing keyboard reading", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    reducedMotion: "reduce",
  });
  page.setDefaultTimeout(2500);
  /** @param {string} name */
  const open = async (name) => {
    await page.goto(new globalThis.URL(name + ".html", import.meta.url).href);
    await page.evaluate(() => document.fonts.ready);
  };
  await t.test("motion fits and keeps language and column boundaries", async () => {
    await open("motion");
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    }
    assert.equal(await page.locator("#timing td[data-th=Duration]").count(), 4);
    assert.ok(!(await page.locator("#flow-demo").innerText()).includes("Ruhig"));
    assert.equal(
      await page
        .locator(".flow-point")
        .first()
        .evaluate((node) => node.getAnimations().length),
      0,
    );
  });
  await t.test("the composer rules keep each column name at 320 pixels", async () => {
    await page.setViewportSize({ width: 320, height: 844 });
    await open("components");
    // The rules of the parts, then the order in which the narrow row gives way.
    for (const [index, column] of ["Part", "Step"].entries()) {
      const table = page.locator("#composer table").nth(index);
      const cells = table.locator("td[data-th=" + column + "]");
      const rows = await table.locator("tbody tr").count();
      assert.ok(rows > 0);
      assert.equal(await cells.count(), rows);
      assert.equal(await cells.first().evaluate((node) => getComputedStyle(node).display), "block");
    }
    assert.equal(await page.locator("#composer table").count(), 2);
  });
  await t.test("palette names and verdict values remain readable", async () => {
    await open("foundations");
    assert.equal(
      await page
        .locator(".ramp .rl")
        .first()
        .evaluate((node) => getComputedStyle(node).mixBlendMode),
      "normal",
    );
    await open("a11y-audit");
    assert.equal(
      await page
        .locator(".sum .big")
        .first()
        .evaluate((node) => getComputedStyle(node).whiteSpace),
      "nowrap",
    );
  });
  await t.test("reading regions can be focused and have accessible names", async () => {
    for (const [file, name] of [
      ["Keiko Icon System", "Lift implementation"],
      ["foundations", "Token source example"],
      ["a11y-audit", "Contrast measurements"],
      ["states", "State token matrix"],
    ]) {
      await open(file);
      const region = page.getByRole("region", { name, exact: true });
      assert.equal(await region.count(), 1);
      await region.focus();
      assert.equal(await region.evaluate((node) => node.matches(":focus")), true);
    }
  });
  await t.test("scroll colours are authored and defer to forced colours", async () => {
    await open("foundations");
    assert.notEqual(
      await page.locator("html").evaluate((node) => getComputedStyle(node).scrollbarColor),
      "auto",
    );
    await page.emulateMedia({ forcedColors: "active" });
    assert.equal(
      await page.locator("html").evaluate((node) => getComputedStyle(node).scrollbarColor),
      "auto",
    );
    await page.emulateMedia({ forcedColors: "none" });
  });
  await t.test("search scope names and density choices are visually distinct", async () => {
    await page.setViewportSize({ width: 320, height: 844 });
    await open("editor-navigation");
    const stage = page.locator("#search .ev-stage");
    assert.equal(await stage.evaluate((node) => getComputedStyle(node).marginInlineStart), "0px");
    const rows = await page.locator(".ev-otab").evaluateAll((nodes) =>
      nodes.map((node) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return range.getClientRects().length;
      }),
    );
    assert.deepEqual(rows, [1, 1, 1, 1, 1]);
    await open("data-grid");
    const density = page.getByRole("radiogroup", { name: "Density" });
    assert.notEqual(await density.evaluate((node) => getComputedStyle(node).columnGap), "normal");
    await density.getByRole("radio", { name: "Compact", exact: true }).press("Space");
    assert.equal(await page.locator("html").getAttribute("data-density"), "compact");
  });
});

webkitTest("named reading regions scroll with arrow keys in WebKit", async (t) => {
  const browser = await webkit.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 320, height: 844 },
    reducedMotion: "reduce",
  });
  for (const [file, name] of [
    ["Keiko Icon System", "Lift implementation"],
    ["foundations", "Token source example"],
    ["a11y-audit", "Contrast measurements"],
    ["states", "State token matrix"],
  ]) {
    await page.goto(new globalThis.URL(file + ".html", import.meta.url).href);
    const region = page.getByRole("region", { name, exact: true });
    assert.equal(await region.evaluate((node) => node.localName), "section", file);
    const before = await region.evaluate((node) => [
      node.scrollWidth,
      node.clientWidth,
      node.scrollLeft,
    ]);
    assert.ok(before[0] > before[1], file + " has content to scroll");
    await region.press("ArrowRight");
    assert.ok(
      (await region.evaluate((node) => node.scrollLeft)) > before[2],
      file + " scrolls right",
    );
    await region.press("ArrowLeft");
    assert.equal(await region.evaluate((node) => node.scrollLeft), before[2]);
  }
});
