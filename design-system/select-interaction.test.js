import assert from "node:assert/strict";
import { test } from "node:test";
import { engines } from "./test-engines.js";

/** @param {string} name */
const url = (name) => new globalThis.URL(name + ".html", import.meta.url).href;

for (const engine of engines) {
  test(engine.name() + " keeps the select operable around the popup", async (t) => {
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 390, height: 600 } });
    page.setDefaultTimeout(2500);

    await t.test(
      "empty area clicks keep search focus and the search still owns its caret",
      async () => {
        await page.goto(url("components"));
        const select = page.locator("#select-search");
        const trigger = select.getByRole("button");
        await trigger.click();
        const search = select.getByRole("combobox");
        await search.fill("unknown");
        await select.getByRole("status").click();
        assert.ok(await search.evaluate((node) => node.matches(":focus")));
        await page.keyboard.press("Escape");
        assert.equal(await trigger.getAttribute("aria-expanded"), "false");
        assert.ok(await trigger.evaluate((node) => node.matches(":focus")));

        await page.keyboard.press("Space");
        await search.fill("review");
        await search.evaluate((node) => {
          if (node instanceof window.HTMLInputElement) node.setSelectionRange(0, 0);
        });
        await search.click();
        assert.equal(
          await search.evaluate(
            (node) => node instanceof window.HTMLInputElement && node.selectionStart,
          ),
          6,
        );
        await page.keyboard.press("ControlOrMeta+a");
        await page.keyboard.type("research");
        assert.ok(await select.getByRole("option", { name: "Research" }).isVisible());
        await page.keyboard.press("Escape");
        assert.equal(await trigger.getAttribute("aria-expanded"), "false");
        assert.ok(await trigger.evaluate((node) => node.matches(":focus")));
      },
    );
    for (const [name, lang, override, expected] of /** @type {const} */ ([
      ["English", null, null, "No matches"],
      ["nearest German language", "de-CH", null, "Keine Treffer"],
      ["page-authored text", "de", "Keine passenden Modelle", "Keine passenden Modelle"],
    ])) {
      await t.test(`empty search uses ${name}`, async () => {
        await page.goto(url("components"));
        const select = page.locator("#select-search");
        await select.evaluate(
          (node, settings) => {
            if (!(node instanceof window.HTMLElement)) throw new Error("Expected a select element");
            if (settings.lang) node.parentElement?.setAttribute("lang", settings.lang);
            if (settings.override !== null) node.dataset.empty = settings.override;
          },
          { lang, override },
        );
        await select.getByRole("button").click();
        await select.getByRole("combobox").fill("unknown");
        const status = select.getByRole("status");
        assert.ok(await status.isVisible());
        assert.equal(await status.innerText(), expected);
      });
    }
    await t.test("arrows still change the active option after clicking popup padding", async () => {
      await page.goto(url("controls"));
      const select = page.locator("#view");
      const trigger = select.getByRole("button");
      await trigger.click();
      const popup = await select.locator(".c-keiko-select-popup").boundingBox();
      assert.ok(popup);
      await page.mouse.click(popup.x + popup.width / 2, popup.y + 2);
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      assert.match((await trigger.getAttribute("aria-label")) ?? "", /List/u);
      assert.equal(await trigger.getAttribute("aria-expanded"), "false");
    });

    await t.test("a keyboard open brings an offscreen trigger and its list into view", async () => {
      await page.goto(url("controls"));
      const trigger = page.locator("#view").getByRole("button");
      await trigger.focus();
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      assert.ok(await trigger.evaluate((node) => node.getBoundingClientRect().bottom < 0));
      await page.keyboard.press("ArrowDown");
      const list = page.getByRole("listbox");
      assert.ok(await list.isVisible());
      const anchor = await trigger.boundingBox();
      const popup = await list.boundingBox();
      assert.ok(anchor && anchor.y >= 0 && anchor.y + anchor.height <= 600);
      assert.ok(popup && popup.y >= 0 && popup.y + popup.height <= 600);
      assert.ok(await list.evaluate((node) => node.matches(":focus")));
      await page.keyboard.press("Escape");
      assert.ok(await list.isHidden());
    });

    await t.test(
      "an outside click dismisses without taking focus from the clicked field",
      async () => {
        await page.goto(url("controls"));
        const trigger = page.locator("#view").getByRole("button");
        await trigger.click();
        const filter = page.locator("#filter");
        await filter.click();
        assert.equal(await trigger.getAttribute("aria-expanded"), "false");
        assert.ok(await filter.evaluate((node) => node.matches(":focus")));
      },
    );

    await t.test("a keyboard-opened second select replaces the first popup", async () => {
      await page.goto(url("controls"));
      const first = page.locator("#view").getByRole("button");
      const second = page.locator("#refresh").getByRole("button");
      await first.click();
      await second.focus();
      assert.equal(await first.getAttribute("aria-expanded"), "true");
      await page.keyboard.press("ArrowDown");
      assert.equal(await first.getAttribute("aria-expanded"), "false");
      assert.equal(await second.getAttribute("aria-expanded"), "true");
      assert.equal(await page.getByRole("listbox").count(), 1);
    });

    await t.test("resize repositions an open select", async () => {
      await page.goto(url("controls"));
      await page.addStyleTag({
        content: "@media (max-width: 380px) { #view { margin-left: 32px } }",
      });
      await page.locator("#view").getByRole("button").click();
      const popup = page.locator("#view .c-keiko-select-popup");
      const before = await popup.boundingBox();
      assert.ok(before);
      await page.setViewportSize({ width: 375, height: 600 });
      await page.waitForFunction((previousLeft) => {
        const anchor = document.querySelector("#view-trigger")?.getBoundingClientRect();
        const menu = document
          .querySelector("#view .c-keiko-select-popup:popover-open")
          ?.getBoundingClientRect();
        return (
          anchor && menu && menu.left !== previousLeft && Math.abs(menu.left - anchor.left) < 1
        );
      }, before.x);
    });

    await t.test("scrolling an open select out of view closes it", async () => {
      await page.goto(url("controls"));
      const trigger = page.locator("#view").getByRole("button");
      await trigger.click();
      const popup = page.locator("#view .c-keiko-select-popup");
      assert.ok(await popup.isVisible());
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      assert.ok(await trigger.evaluate((node) => node.getBoundingClientRect().bottom < 0));
      await popup.waitFor({ state: "hidden" });
    });

    await t.test("typing on the closed trigger ignores the last search filter", async () => {
      await page.goto(url("components"));
      const select = page.locator("#select-search");
      const trigger = select.getByRole("button");
      await trigger.click();
      await select.getByRole("combobox").fill("unknown");
      await page.keyboard.press("Escape");
      await page.keyboard.press("r");
      assert.equal(await trigger.getAttribute("aria-expanded"), "true");
      const research = select.getByRole("option", { name: "Research", exact: true });
      assert.ok(await research.isVisible());
      const id = await research.getAttribute("id");
      assert.ok(id);
      assert.equal(await select.getByRole("combobox").getAttribute("aria-activedescendant"), id);
      await page.keyboard.press("Enter");
      assert.equal(await trigger.getAttribute("aria-expanded"), "false");
      assert.match((await trigger.getAttribute("aria-label")) ?? "", /Research/u);
    });
  });

  test(engine.name() + " advances focus with Tab out of an open select", async (t) => {
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 390, height: 600 } });
    page.setDefaultTimeout(2500);
    for (const [name, selector, role] of /** @type {const} */ ([
      ["controls", "#view", "listbox"],
      ["components", "#select-search", "combobox"],
    ])) {
      for (const [key, destination] of [
        ["Tab", "After select"],
        ["Shift+Tab", "Before select"],
      ]) {
        await t.test(`${name} advances on ${key}`, async () => {
          await page.goto(url(name));
          const select = page.locator(selector);
          await select.evaluate((element) => {
            const before = document.createElement("input");
            before.setAttribute("aria-label", "Before select");
            element.before(before);
            const after = document.createElement("input");
            after.setAttribute("aria-label", "After select");
            element.after(after);
          });
          const trigger = select.getByRole("button");
          const selection = await trigger.getAttribute("aria-label");
          await trigger.focus();
          await page.keyboard.press("ArrowDown");
          assert.equal(await trigger.getAttribute("aria-expanded"), "true");
          assert.ok(await select.getByRole(role).evaluate((element) => element.matches(":focus")));
          await page.keyboard.press("ArrowDown");

          await page.keyboard.press(key);

          assert.equal(await trigger.getAttribute("aria-expanded"), "false");
          assert.equal(await trigger.getAttribute("aria-label"), selection);
          const next = page.getByRole("textbox", { name: destination, exact: true });
          assert.ok(
            await next.evaluate((element) => element.matches(":focus")),
            `${key} should focus ${destination}`,
          );
        });
      }
    }
  });
}
