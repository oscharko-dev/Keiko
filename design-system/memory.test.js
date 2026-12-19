import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { chromium, webkit } from "@playwright/test";

/** @param {import("@playwright/test").Page} page */
async function checkEvidence(page) {
  const city = page.locator("#entry-city");
  assert.match(await city.locator("blockquote").innerText(), /I moved to Berlin/u);
  await city.locator("summary").click();
  assert.match(await city.locator("ol").innerText(), /Hamburg.*10 Dec/u);
  const edit = city.getByRole("button", { name: "Edit" });
  await edit.press("Enter");
  await page.keyboard.press("Escape");
  assert.ok(await edit.evaluate((el) => el.matches(":focus")));
  await edit.click();
  await page.locator("#memory-edit-value").fill("   ");
  await page.getByText("Save memory").click();
  assert.ok(await page.locator("#memory-edit-error").isVisible());
  await page.locator("#memory-edit-value").fill("You work in Vienna.");
  await page.getByText("Save memory").click();
  assert.match(
    await page
      .locator(".mem-statement")
      .allInnerTexts()
      .then((items) => items.join(" ")),
    /Vienna/u,
  );
  assert.match((await city.locator("ol").textContent()) ?? "", /Berlin/u);
  const search = page.locator("#memory-search");
  await search.fill("Berlin");
  assert.equal(await page.locator(".mem-entry").count(), 0);
  await page.getByText("Clear search", { exact: true }).click();
  await page.locator("#memory-undo-action").click();
  assert.equal(await page.locator(".mem-statement").getByText("You work in Berlin.").count(), 1);
  await city.getByText("Mark as wrong").click();
  assert.equal(await city.count(), 0);
  await page.locator("#memory-undo-action").click();
  assert.ok(await city.isVisible());
  assert.doesNotMatch(await page.locator("#memory-log").innerText(), /Berlin|Vienna|Travel/u);
}

/** @param {import("@playwright/test").Page} page */
async function checkPrivacy(page) {
  await page.locator("#memory-used").click();
  assert.match(await page.locator("#memory-provenance-value").innerText(), /summaries/u);
  await page.keyboard.press("Escape");
  const chips = page.locator(".mem-privacy");
  assert.equal(await chips.count(), 2);
  const geometry = await chips.evaluateAll((nodes) =>
    nodes.map((el) => {
      const style = getComputedStyle(el);
      return [
        style.backgroundColor,
        style.borderRadius,
        style.height,
        style.fontSize,
        el.getBoundingClientRect().top,
      ];
    }),
  );
  assert.deepEqual(geometry[0], geometry[1]);
  await page.selectOption("#memory-scenario", "learning");
  await chips.first().click();
  assert.equal(await chips.first().getAttribute("aria-pressed"), "true");
  assert.equal(await chips.last().getAttribute("aria-pressed"), "false");
  assert.ok(await page.locator("#memory-complete").isHidden());
  await chips.first().click();
  await page.selectOption("#memory-scenario", "retry");
  await page.locator("#memory-learning-retry").click();
  await page.locator("#memory-complete").click();
  assert.match(await page.locator("#memory-count").innerText(), /6 memories/u);
  await page.locator("#memory-toggle").click();
  assert.match(await page.locator("#memory-learning-state").innerText(), /paused/u);
  await page.locator("#memory-off").click();
  assert.ok(await chips.first().isDisabled());
  assert.ok(await page.locator("#memory-used").isHidden());
  await page.locator("#memory-toggle").click();
  await page.locator(".mem-disclosure").first().click();
  await page.locator("#entry-summary").getByRole("button", { name: "Forget" }).click();
  await page.locator("#memory-confirm-action").click();
  await page.locator("#memory-used").click();
  assert.match(await page.locator("#memory-provenance-value").innerText(), /no longer available/u);
  await page.keyboard.press("Escape");
}

/** @param {import("@playwright/test").Page} page */
async function checkScope(page) {
  await page.selectOption("#memory-scope", "planning");
  assert.equal(await page.locator(".mem-entry").count(), 2);
  assert.ok(await page.locator("#memory-used").isHidden());
  const download = page.waitForEvent("download");
  await page.locator("#memory-export").click();
  const saved = await download;
  const text = readFileSync(await saved.path(), "utf8");
  assert.match(text, /planning/u);
  assert.doesNotMatch(text, /history|quote|Berlin|Hamburg|Travel/u);
  await saved.delete();
  await page.locator("#memory-select-all").check();
  await page.locator("#memory-forget-selected").click();
  assert.match(await page.locator("#memory-confirm-help").innerText(), /2 memories.*Q4 planning/u);
  await page.locator("#memory-confirm-action").click();
  assert.equal(await page.locator(".mem-entry").count(), 0);
  await page.locator("#memory-undo-action").click();
  assert.equal(await page.locator(".mem-entry").count(), 2);
  await page.locator("#memory-clear").click();
  await page.keyboard.press("Escape");
  assert.equal(await page.locator(".mem-entry").count(), 2);
  await page.locator("#memory-clear").click();
  assert.match(
    await page.locator("#memory-confirm-help").innerText(),
    /7 memories across all spaces/u,
  );
  await page.locator("#memory-confirm-action").click();
  await page.selectOption("#memory-scope", "personal");
  assert.equal(await page.locator(".mem-entry").count(), 0);
  assert.ok(await page.locator("#memory-export").isDisabled());
  assert.ok(await page.locator("#memory-undo").isHidden());
}

/** @param {import("@playwright/test").Page} page */
async function checkStates(page) {
  await page.addScriptTag({ path: createRequire(import.meta.url).resolve("axe-core/axe.min.js") });
  await page.setViewportSize({ width: 320, height: 740 });
  for (const state of [
    "first",
    "policy",
    "offline",
    "loading",
    "error",
    "empty",
    "retry",
    "ready",
  ]) {
    await page.selectOption("#memory-scenario", state);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
    const failures = await page.evaluate(async () => {
      const result = await window.axe.run({
        runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] },
      });
      return result.violations.map((v) => [v.id, v.nodes.map((n) => n.target)]);
    });
    assert.deepEqual(failures, [], state + JSON.stringify(failures));
    if (["first", "policy", "offline", "loading", "error"].includes(state)) {
      assert.ok(await page.locator("#memory-export").isHidden());
      assert.equal(await page.locator(".mem-entry").count(), 0);
      assert.ok(await page.locator(".mem-privacy").first().isDisabled());
      await page.locator("#memory-recover").click();
      assert.ok(await page.locator("#memory-search").isVisible());
    }
  }
}

/** @param {import("@playwright/test").Page} page */
async function checkRevocation(page) {
  await page.selectOption("#memory-scenario", "retry");
  await page.locator("#entry-city").getByRole("button", { name: "Edit" }).click();
  await page.locator("#memory-edit-value").fill("You prefer a short agenda.");
  await page.getByText("Save memory").click();
  await page.locator("#entry-city").getByRole("button", { name: "Forget" }).click();
  await page.locator("#memory-confirm-action").click();
  await page.locator("#memory-learning-retry").click();
  await page.locator("#memory-complete").click();
  assert.equal(
    await page.locator(".mem-statement").getByText("You prefer a short agenda.").count(),
    0,
  );
  await page.locator("#memory-undo-action").click();
  assert.equal(
    await page.locator(".mem-statement").getByText("You prefer a short agenda.").count(),
    1,
  );
  await page.selectOption("#memory-scenario", "retry");
  await page.locator("#memory-clear").click();
  await page.locator("#memory-confirm-action").click();
  assert.ok(await page.locator("#memory-learning-retry").isHidden());
  assert.equal(await page.locator(".mem-entry").count(), 0);
}

/** @param {import("@playwright/test").Page} page */
async function checkLearningBounds(page) {
  const box = await page.locator(".mem-row-check").first().boundingBox();
  assert.ok(box && box.width >= 24 && box.height >= 24);
  await page.locator("#memory-off").click();
  await page.selectOption("#memory-scenario", "retry");
  assert.ok(await page.locator("#memory-learning-retry").isHidden());
  assert.equal(await page.locator("#memory-toggle").innerText(), "Allow memory");
  await page.locator("#memory-toggle").click();
  await page.selectOption("#memory-scenario", "learning");
  await page.locator("#memory-keep-undo").check();
  await page.locator("#entry-city").getByText("Mark as wrong").click();
  await page.locator("#memory-complete").click();
  await page.selectOption("#memory-scope", "planning");
  assert.ok(await page.locator("#memory-undo-action").isHidden());
  await page.selectOption("#memory-scope", "personal");
  await page.locator("#memory-undo-action").click();
  assert.ok(await page.locator("#entry-city").isVisible());
  assert.match(await page.locator("#memory-count").innerText(), /6 memories/u);
}

test("Memory reference in both palettes", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const theme of ["light", "dark"]) {
    await t.test(theme, async () => {
      const page = await browser.newPage({
        viewport: { width: 1280, height: 960 },
        hasTouch: theme === "dark",
        reducedMotion: "reduce",
      });
      page.setDefaultTimeout(4000);
      await page.addInitScript((value) => localStorage.setItem("keiko-ds-theme", value), theme);
      await page.goto(new globalThis.URL("memory.html", import.meta.url).href);
      assert.equal(await page.locator("html").getAttribute("data-theme"), theme);
      await checkEvidence(page);
      await checkPrivacy(page);
      await checkScope(page);
      await page.reload();
      await checkStates(page);
      await checkRevocation(page);
      await page.reload();
      await checkLearningBounds(page);
      await page.reload();
      await page.evaluate(() => (document.documentElement.dataset.hc = "more"));
      await checkStates(page);
      await page.emulateMedia({ forcedColors: "active" });
      await page.locator("#memory-search").press("Tab");
      const focus = await page
        .locator(":focus")
        .evaluate((el) => getComputedStyle(el).outlineStyle);
      assert.notEqual(focus, "none");
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
      await page.close();
    });
  }
});

test("WebKit keeps both edited drafts and privacy choices during the dictation example", async (t) => {
  const browser = await webkit.launch();
  t.after(() => browser.close());
  for (const theme of ["light", "dark"]) {
    const page = await browser.newPage({ reducedMotion: "reduce" });
    page.setDefaultTimeout(4000);
    await page.addInitScript((value) => localStorage.setItem("keiko-ds-theme", value), theme);
    await page.goto(new globalThis.URL("memory.html", import.meta.url).href);
    const forms = page.locator("[data-memory-composer] form");
    assert.equal(await forms.count(), 2);
    for (const form of await forms.all()) {
      const privacy = form.locator(".mem-privacy");
      await privacy.click();
      const input = form.locator("textarea");
      const draft = "Review the tests";
      await input.pressSequentially(draft);
      await input.press("ControlOrMeta+a");
      await form.getByRole("button", { name: "Dictate" }).click();
      assert.equal(await input.inputValue(), draft);
      assert.equal(await privacy.getAttribute("aria-pressed"), "true");
      assert.ok(await input.evaluate((node) => node.matches(":focus")));
      assert.match(await form.getByRole("status").innerText(), /Dictation unavailable/u);
      const link = form.getByRole("link", { name: /new tab/u });
      assert.equal(await link.getAttribute("href"), "workspace.html#compose");
      assert.equal(await link.getAttribute("target"), "_blank");
      await input.press("ControlOrMeta+z");
      assert.equal(await input.inputValue(), "");
      await input.press("ControlOrMeta+Shift+z");
      assert.equal(await input.inputValue(), draft);
    }
    await page.close();
  }
});
