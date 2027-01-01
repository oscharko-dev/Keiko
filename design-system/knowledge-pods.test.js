// The Knowledge Pods reference states the product's own words. These checks read the message
// catalogs of the product, so a renamed state, menu entry or question fails here.
import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { chromiumTest as test } from "./test-engines.js";
import { DE_LOCAL_KNOWLEDGE_MESSAGES as de } from "../packages/keiko-ui/src/app/local-knowledge/local-knowledge-i18n.de.ts";
import { EN_LOCAL_KNOWLEDGE_MESSAGES as en } from "../packages/keiko-ui/src/app/local-knowledge/local-knowledge-i18n.en.ts";

const page = new globalThis.URL("knowledge-pods.html", import.meta.url).href;

/** The product's message with its placeholders filled.
 * @param {Readonly<Record<string, string>>} catalog
 * @param {string} key
 * @param {Readonly<Record<string, string>>} [values] */
function message(catalog, key, values = {}) {
  const text = catalog["localKnowledge." + key];
  assert.ok(text, key);
  return text.replace(/\{(\w+)\}/gu, (_match, name) => values[name] ?? "");
}

test("the pod specimens and tables use the product's words", async () => {
  const browser = await chromium.launch();
  try {
    const tab = await browser.newPage();
    for (const [language, catalog, files, folder] of /** @type {const} */ ([
      ["en", en, "12,480", "Documents"],
      ["de", de, "12.480", "Dokumente"],
    ])) {
      await tab.goto(`${page}?lang=${language}`);
      const copy = async (/** @type {string} */ key) =>
        (await tab.locator(`[data-copy="${key}"]`).first().innerText())
          .replace(/\s+/gu, " ")
          .trim();
      assert.equal(
        await copy("broad.t"),
        message(catalog, "add.broad.title.count", { folder }),
        language,
      );
      assert.equal(
        await copy("broad.tx"),
        message(catalog, "add.broad.text.exact", { count: files }),
        language,
      );
      assert.equal(await copy("broad.add"), message(catalog, "add.broad.confirm"), language);
      assert.equal(
        await copy("hint.sm.tt"),
        message(catalog, "detail.partial.searchModel.title.one"),
        language,
      );
      assert.equal(
        await copy("hint.sm.tx"),
        message(catalog, "detail.partial.searchModel.description"),
        language,
      );
      assert.equal(
        await copy("lr.row.partsm"),
        message(catalog, "pod.meta.partlyReadSearchModel", { done: "4", total: "5", count: "1" }),
        language,
      );
    }

    const states = await tab
      .locator('section[aria-label="Pod states table"] tbody td:first-child')
      .allInnerTexts();
    const named = states.map((text) => text.trim());
    for (const [key, english] of Object.entries(en)) {
      const state = key.match(/^localKnowledge\.pod\.state\.(\w+)$/u)?.[1];
      // The two templated entries are sentences, not states.
      if (!state || english.includes("{")) continue;
      const german = message(de, "pod.state." + state);
      assert.ok(named.includes(`${english} / ${german}`), `${english} / ${german}`);
    }

    const menu = await tab.locator("td.old", { hasText: "Row menu" }).locator("+ td").innerText();
    for (const key of ["pod.menu.open", "pod.menu.placeOnCanvas", "pod.menu.removeDocuments"])
      assert.ok(menu.includes(message(en, key)), key);
    assert.doesNotMatch(menu, /Add to\s+collection/u);
  } finally {
    await browser.close();
  }
});
