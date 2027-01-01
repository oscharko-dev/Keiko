// A German frame specimen is German for a screen reader too: no window keeps an English name.
import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { chromiumTest as test } from "./test-engines.js";

const page = new globalThis.URL("coding-workbench-frame.html", import.meta.url).href;
/** Product names and words that are the same in both languages. */
const SAME_IN_BOTH = new Set(["Plan", "Git", "Chat", "Pull request"]);

test("every accessible name in a specimen window changes with the language", async () => {
  const browser = await chromium.launch();
  try {
    const tab = await browser.newPage();
    const names = async (/** @type {string} */ query) => {
      await tab.goto(page + query);
      return tab.evaluate(() =>
        Array.from(
          document.querySelectorAll(".wf-win, .wf-smalls, .wf-approval, .wf-switch"),
          (root) =>
            [root, ...root.querySelectorAll("[aria-label]")]
              .filter((element) => element.hasAttribute("aria-label"))
              .map((element) => element.getAttribute("aria-label") ?? ""),
        ).flat(),
      );
    };
    const english = await names("");
    const german = await names("?lang=de");
    assert.ok(english.length > 0);
    assert.equal(german.length, english.length);
    assert.deepEqual(
      english.filter((name, at) => name === german[at] && !SAME_IN_BOTH.has(name)),
      [],
    );
  } finally {
    await browser.close();
  }
});
