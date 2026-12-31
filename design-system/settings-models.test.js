// The model settings reference names the product's buttons.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chromium } from "@playwright/test";
import { chromiumTest as test } from "./test-engines.js";

const page = new globalThis.URL("settings-models.html", import.meta.url).href;
const messages = JSON.parse(
  readFileSync(
    new globalThis.URL(
      "../packages/keiko-ui/src/app/components/desktop/widgets/panels/settings-i18n.messages.json",
      import.meta.url,
    ),
    "utf8",
  ),
);

test("a failed check and the verified values carry the product's button labels", async () => {
  const browser = await chromium.launch();
  try {
    const tab = await browser.newPage();
    for (const language of /** @type {const} */ (["en", "de"])) {
      await tab.goto(`${page}?lang=${language}`);
      const failed = tab.locator("#mock-details .sm-row:has(.sm-st--danger) .sm-act .c-btn");
      assert.equal(
        (await failed.innerText()).trim(),
        messages["settings.models.runReadiness"][language],
      );
    }
    const caption = await tab.locator("#details .sm-cap").innerText();
    assert.ok(
      caption.replace(/\s+/gu, " ").includes(messages["settings.models.applyVerifiedValues"].en),
    );
  } finally {
    await browser.close();
  }
});
