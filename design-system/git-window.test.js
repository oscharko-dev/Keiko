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

test("the refusal tables, confirmations and folder question use the product's words", async () => {
  const browser = await chromium.launch();
  try {
    const tab = await browser.newPage();
    await tab.goto(page);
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
