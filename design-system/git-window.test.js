// The Git window reference states the product's own words, in both languages and row for row.
import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { chromiumTest as test } from "./test-engines.js";
import { optionalWidgetMessages } from "./product-messages.js";

const page = new globalThis.URL("git-window.html", import.meta.url).href;
/** Values the refusal tables show for the product's placeholders. */
const EXAMPLE = { branch: "feature-x", number: "7", base: "release/1", ref: "origin/feature-x" };

/** @param {string} text */
function filled(text) {
  return text.replace(/\{(\w+)\}/gu, (match, name) =>
    name in EXAMPLE ? EXAMPLE[/** @type {keyof typeof EXAMPLE} */ (name)] : match,
  );
}

test("selected modified marks and operators retain 4.5:1 on the actual Git rows", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const tab = await browser.newPage();
  await tab.goto(page);
  await tab.addScriptTag({ url: new globalThis.URL("a11y-measure.js", import.meta.url).href });
  await tab.emulateMedia({ reducedMotion: "reduce" });
  for (const theme of ["light", "dark"]) {
    await tab.evaluate((name) => {
      // Match the theme control so WebKit samples the settled palette during the switch.
      document.documentElement.dataset.paletteSwitch = "";
      document.documentElement.dataset.theme = name;
    }, theme);
    for (const selector of [".gw-file.sel .gw-status.M", ".gw-drow.del .t-op"]) {
      const ratio = await tab
        .locator(selector)
        .first()
        .evaluate((element) => {
          const style = getComputedStyle(element);
          const row = element.closest(".gw-drow");
          const background = getComputedStyle(row ?? element).backgroundColor;
          const active = document.documentElement.dataset.theme;
          if (!active) throw new Error("Missing Git preview theme");
          return window.KeikoA11y.measure({
            fg: style.color,
            bg: background,
            base: row ? "var(--ed-bg)" : "var(--surface)",
            min: 4.5,
          }).ratios[active];
        });
      assert.ok(
        typeof ratio === "number" && ratio >= 4.5,
        `${selector} in ${theme} has contrast ${ratio}`,
      );
    }
  }
});

test("the refusal tables, confirmations and folder question use the product's words", async () => {
  const browser = await chromium.launch();
  try {
    const tab = await browser.newPage();
    await tab.goto(page);
    assert.equal(await tab.locator("header.phero .lead").count(), 1);
    assert.equal(await tab.locator(".gw-states + .gw-frame").count(), 1);
    assert.deepEqual(await tab.locator(".gw-states button").allTextContents(), [
      "Changes",
      "History",
      "Empty",
    ]);
    const catalogs = { en: optionalWidgetMessages("en"), de: optionalWidgetMessages("de") };
    /** @type {Record<string, number>} */
    const rows = {};
    for (const language of /** @type {const} */ (["en", "de"])) {
      const catalog = catalogs[language];
      const message = (/** @type {string} */ key) => {
        const text = catalog.get("gitClientWindow." + key);
        assert.ok(text, key);
        return text;
      };
      const table = tab.locator(`table.gw-says[lang="${language}"]`);
      rows[language] = await table.locator("tbody tr").count();
      const titles = await table.locator("tbody b").allInnerTexts();
      const shown = titles.map((title) => title.replace(/\s+/gu, " ").trim());
      for (const reason of [
        "branch-unreadable",
        "branch-unreadable-update",
        "created-unconfirmed",
        "send-unavailable",
      ]) {
        const title = filled(message(`send.${reason}.title`));
        assert.ok(shown.includes(title), `${language}: ${title}`);
      }
      const text = await tab.locator(`[lang="${language}"].gw-ask`).allInnerTexts();
      const asks = text.join("\n").replace(/\s+/gu, " ");
      for (const key of [
        "confirm.push.asOf",
        "initialize.title",
        "initialize.body",
        "initialize.action",
      ])
        assert.ok(asks.includes(message(key)), `${language}: ${key}`);
    }
    assert.equal(rows.de, rows.en);
  } finally {
    await browser.close();
  }
});
