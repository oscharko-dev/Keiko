import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import postcss from "postcss";
import { chromium } from "@playwright/test";
import { assertTrackPaint } from "./paint-test-support.js";
import { chromiumTest as test } from "./test-engines.js";

/** @param {import("@playwright/test").Page} page @param {string} name */
async function open(page, name) {
  await page.goto(new globalThis.URL(name + ".html", import.meta.url).href);
}

test("reference inputs paint their own checkbox, progress and disclosure surfaces", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ reducedMotion: "reduce" });
  await t.test("checkbox keeps the actual input and paints the shared mark", async () => {
    await open(page, "controls");
    const control = page.locator("#density");
    const paint = control.locator("+ .bx");
    assert.equal(await paint.count(), 1);
    await control.check();
    assert.equal(
      await paint.locator("svg").evaluate((icon) => getComputedStyle(icon).opacity),
      "1",
    );
    assert.ok(
      await control.evaluate(
        (input) => (input.closest("label")?.getBoundingClientRect().height ?? 0) >= 24,
      ),
    );
  });
  await t.test("progress paints the native element with a token track and fill", async () => {
    await open(page, "controls");
    const progress = page.getByRole("progressbar");
    assert.equal(await progress.getAttribute("value"), "8");
    assert.equal(await progress.getAttribute("max"), "12");
    assert.equal(await progress.evaluate((node) => getComputedStyle(node).appearance), "none");
    await assertTrackPaint(progress, ["--progress-ink", "--progress-track"]);
  });
  await t.test("progress paint verification requires disjoint token rounding ranges", async () => {
    await open(page, "controls");
    const progress = page.getByRole("progressbar");
    for (const trackChannel of [129, 130]) {
      await progress.evaluate((element, channel) => {
        if (!(element instanceof window.HTMLElement))
          throw new Error("Expected a progress element");
        element.style.setProperty("--progress-ink", "rgb(128 128 128)");
        element.style.setProperty("--progress-track", "rgb(" + channel + " 128 128)");
      }, trackChannel);
      await assert.rejects(
        assertTrackPaint(progress, ["--progress-ink", "--progress-track"]),
        /track and fill rounding ranges overlap/u,
      );
    }
  });
  await t.test("disclosure shows the shared glyph and can still be toggled", async () => {
    await open(page, "guide");
    const summary = page.locator("#foundation > summary");
    assert.equal(await summary.evaluate((node) => getComputedStyle(node).listStyleType), "none");
    assert.notEqual(
      await summary.evaluate((node) => getComputedStyle(node, "::before").maskImage),
      "none",
    );
    assert.ok(await page.locator("#foundation[open]").count());
    await summary.press("Space");
    assert.ok(await page.locator("#foundation:not([open])").count());
    await summary.press("Space");
    assert.ok(await page.locator("#foundation[open]").count());
  });
});

test("library search paints a Lift clear target and keeps its native action", async (t) => {
  const css = readFileSync(new globalThis.URL("ds.css", import.meta.url), "utf8");
  const rule = postcss
    .parse(css)
    .nodes.find(
      (node) =>
        node.type === "rule" &&
        node.selector === '.ds input[type="search"]::-webkit-search-cancel-button',
    );
  assert.ok(rule?.type === "rule");
  const props = new Map(
    rule.nodes.flatMap((node) => (node.type === "decl" ? [[node.prop, node.value]] : [])),
  );
  assert.equal(props.get("appearance"), "none");
  assert.match(props.get("mask") ?? "", /data:image\/svg\+xml/u);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await open(page, "controls");
  const search = page.getByRole("searchbox", { name: "Find a page" });
  await search.fill("motion");
  const [offset, box] = await Promise.all([
    search.evaluate((node) => {
      const field = getComputedStyle(node);
      return (
        Number.parseFloat(field.paddingInlineEnd) +
        Number.parseFloat(field.getPropertyValue("--target-floor")) / 2
      );
    }),
    search.boundingBox(),
  ]);
  assert.ok(box);
  await page.mouse.click(box.x + box.width - offset, box.y + box.height / 2);
  assert.equal(await search.inputValue(), "");
});

test("search focus is painted by the shared shell only", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ forcedColors: "active" });
  await open(page, "workspace");
  const input = page.getByRole("searchbox", { name: "Search chat history" });
  await input.press("Home");
  const outlines = await input.evaluate((node) => [
    getComputedStyle(node).outlineStyle,
    getComputedStyle(node.closest(".c-search") ?? node).outlineStyle,
  ]);
  assert.deepEqual(outlines, ["none", "solid"]);
});

test("the composer ring belongs to text editing and never doubles a chip ring", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await open(page, "workspace");
  const shell = page.locator(".c-composer").first();
  const idleShadow = await shell.evaluate((node) => getComputedStyle(node).boxShadow);
  const chip = shell.locator(".cmpModelChip");
  await chip.press("Home");
  assert.ok(await chip.evaluate((node) => node.matches(":focus-visible")));
  assert.equal(await shell.evaluate((node) => getComputedStyle(node).boxShadow), idleShadow);
  const draft = shell.locator("textarea");
  await draft.press("Home");
  assert.deepEqual(
    await draft.evaluate((node) => [
      getComputedStyle(node).outlineStyle,
      getComputedStyle(node).boxShadow,
    ]),
    ["none", "none"],
  );
  assert.equal(await shell.evaluate((node) => getComputedStyle(node).outlineStyle), "solid");
  await page.emulateMedia({ forcedColors: "active" });
  await draft.press("Home");
  assert.equal(await draft.evaluate((node) => getComputedStyle(node).outlineStyle), "none");
  assert.equal(await shell.evaluate((node) => getComputedStyle(node).outlineStyle), "solid");
});
