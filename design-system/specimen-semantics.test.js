import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chromium } from "@playwright/test";
import { chromiumTest as test } from "./test-engines.js";

test("reference labels distinguish passive icon specimens and selectable radios", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await t.test("native glyphs carry their dimensions before Lift renders", async () => {
    for (const [file, count] of /** @type {const} */ ([
      ["components.html", 8],
      ["files.html", 10],
    ])) {
      const markup = readFileSync(new globalThis.URL(file, import.meta.url), "utf8");
      const sizes = await page.evaluate((source) => {
        const parsed = new window.DOMParser().parseFromString(source, "text/html");
        return Array.from(parsed.querySelectorAll('svg[role="img"][data-licon]'), (icon) => [
          Number(icon.getAttribute("width")),
          Number(icon.getAttribute("height")),
        ]);
      }, markup);
      assert.equal(sizes.length, count);
      assert.ok(
        sizes.every(([width, height]) => width > 0 && width === height),
        file,
      );
    }
  });
  await t.test("window glyph samples do not impersonate buttons", async () => {
    await page.goto(new globalThis.URL("Keiko Icon System.html", import.meta.url).href);
    assert.ok((await page.locator(".kx-ctl[aria-hidden=true]").count()) > 0);
    assert.equal(await page.locator("button.kx-ctl").count(), 0);
  });
  await t.test("the Files viewer clearly depicts a static window", async () => {
    await page.goto(new globalThis.URL("files.html", import.meta.url).href);
    const viewer = page.getByRole("figure", { name: "Image viewer snapshots" });
    assert.equal(await viewer.getByRole("button").count(), 0);
    const imageName = { name: "Next image", exact: true };
    const next = viewer.getByRole("img", imageName);
    assert.ok(await next.isVisible());
    assert.ok(
      await next.evaluate(
        (node) => node instanceof window.SVGSVGElement && node.querySelector("path") !== null,
      ),
    );
    const frame = viewer.locator(".ff-act").filter({ has: page.getByRole("img", imageName) });
    const before = await frame.evaluate((node) => getComputedStyle(node).backgroundColor);
    await next.hover();
    assert.equal(await frame.evaluate((node) => getComputedStyle(node).backgroundColor), before);
    assert.ok(await page.getByRole("tooltip").isHidden());
  });
  await t.test("the Editor status example can be dismissed with the keyboard", async () => {
    await page.goto(new globalThis.URL("editor-chrome.html", import.meta.url).href);
    const notice = page.locator(".ev-status").filter({ hasText: "Verification: failed" });
    await notice.getByRole("button", { name: "Dismiss" }).press("Enter");
    assert.ok(await notice.getByText("Verification: failed").isHidden());
    assert.ok(await notice.evaluate((node) => node.matches(":focus")));
  });
  await t.test("composer drawings keep only their real draft and gauge interactions", async () => {
    await page.goto(new globalThis.URL("components.html", import.meta.url).href);
    const composer = page.locator("#composer .c-composer");
    assert.equal(await composer.getByRole("button").count(), 0);
    const draft = composer.getByRole("textbox");
    const help = page.locator("#composer-example-caption");
    assert.doesNotMatch(await help.innerText(), /\.cmp-input/u);
    assert.ok(
      await page.getByText(".cmp-box / .cmp-input / .cmp-send", { exact: true }).isVisible(),
    );
    const initial = await draft.evaluate((node) => node.getBoundingClientRect().height);
    await draft.fill("A longer draft\n".repeat(8));
    assert.ok((await draft.evaluate((node) => node.getBoundingClientRect().height)) > initial);
    const gauges = page.locator("#speed .sp-grid");
    assert.equal(await gauges.locator('svg[role="img"][data-licon] path').count(), 8);
    assert.equal(
      await gauges.locator('svg[role="img"][data-licon][width="18"][height="18"]').count(),
      8,
    );
    assert.equal(
      await gauges.getByRole("button").count(),
      await gauges.locator(".c-speed-face").count(),
    );
  });
  await t.test("illustrated composer controls stay passive in both themes", async () => {
    await page.goto(new globalThis.URL("components.html", import.meta.url).href);
    const controls = page.locator("#speed .c-composer-bar :is(.c-iconbtn, .c-composer-send)");
    assert.equal(await controls.count(), 8);
    const attach = controls.first();
    await attach.scrollIntoViewIfNeeded();
    const bounds = await attach.boundingBox();
    assert.ok(bounds);
    for (const theme of ["light", "dark"]) {
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
      const modes = await controls.evaluateAll((nodes) =>
        nodes.map((node) => {
          const { cursor, pointerEvents } = getComputedStyle(node);
          return [cursor, pointerEvents];
        }),
      );
      assert.deepEqual(
        modes,
        Array.from({ length: 8 }, () => ["default", "none"]),
        theme,
      );
      const paint = await attach.evaluate((node) => getComputedStyle(node).backgroundColor);
      await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
      assert.equal(await attach.evaluate((node) => node.matches(":hover")), false, theme);
      assert.equal(await attach.evaluate((node) => getComputedStyle(node).backgroundColor), paint);
      await page.mouse.move(0, 0);
    }
  });
  await t.test("the visibility legend names the radio set", async () => {
    await page.goto(new globalThis.URL("inputs.html", import.meta.url).href);
    const group = page.getByRole("group", { name: "Visibility", exact: true });
    assert.equal(await group.getByRole("radio").count(), 3);
    await group.getByRole("radio", { name: "Private" }).press("ArrowRight");
    assert.ok(await group.getByRole("radio", { name: "Team" }).isChecked());
  });
});
