// Run from the repository root with node --test design-system/reference.test.js.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { chromium } from "@playwright/test";
import { createRequire } from "node:module";
import postcss from "postcss";

const here = import.meta.dirname;
/** @param {string} file */
const read = (file) => readFileSync(new globalThis.URL(file, import.meta.url), "utf8");
const sheets = readdirSync(here).filter((name) => name.endsWith(".css"));
const pages = readdirSync(here)
  .filter((name) => name.endsWith(".html"))
  .map((name) => name.slice(0, -5));

test("every published token has a usage rule", () => {
  const catalog = read("tokens.html");
  for (const sheet of sheets) {
    postcss.parse(read(sheet)).walkDecls((declaration) => {
      if (declaration.prop.startsWith("--"))
        assert.ok(catalog.includes(">" + declaration.prop + "<"), declaration.prop);
    });
  }
});

test("surface inventory includes every window and presentation file exactly once", () => {
  const sources = readdirSync(here + "/surfaces")
    .map((name) => read("surfaces/" + name))
    .join("\n");
  const registry = read(
    "../packages/keiko-ui/src/app/components/desktop/windows/WindowsRegistry.ts",
  );
  const union = registry.split("export type WindowType =")[1].split(";\n")[0];
  for (const match of union.matchAll(/\| "([a-zA-Z]+)"/gu))
    assert.ok(read("AUDIT.md").includes("`" + match[1] + "`"), match[1]);
  for (const pkg of ["keiko-ui", "keiko-editor"]) {
    const root = "packages/" + pkg + "/src/";
    for (const name of readdirSync(here + "/../" + root, { recursive: true, encoding: "utf8" })) {
      const path = name.replaceAll("\\", "/");
      if (
        !/\.(?:tsx|css)$/u.test(path) ||
        /\.test\.|TestSupport|test-harness|test-utils\//u.test(path)
      )
        continue;
      assert.equal(sources.split(root + path + ")").length, 2, path);
    }
  }
});

/** @param {import("@playwright/test").Browser} browser
 * @param {string} name
 * @param {string} theme */
async function visit(browser, name, theme) {
  const page = await browser.newPage({
    viewport: { width: 1280, height: 960 },
    reducedMotion: "reduce",
    hasTouch: name === "components",
  });
  page.setDefaultTimeout(5000);
  await page.addInitScript((value) => localStorage.setItem("keiko-ds-theme", value), theme);
  await page.goto(new globalThis.URL(name + ".html", import.meta.url).href);
  await page.evaluate(() => document.fonts.ready);
  assert.equal(await page.locator("html").getAttribute("data-theme"), theme);
  return page;
}

/** @param {import("@playwright/test").Page} page */
async function accessibility(page) {
  await page.addScriptTag({ path: createRequire(import.meta.url).resolve("axe-core/axe.min.js") });
  const failures = await page.evaluate(async () => {
    const results = await window.axe.run({
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] },
    });
    return results.violations.map((v) => [v.id, v.nodes.map((n) => n.target)]);
  });
  assert.deepEqual(failures, []);
  await page.setViewportSize({ width: 320, height: 800 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
}

/** @param {import("@playwright/test").Page} page */
async function exerciseComposer(page) {
  const boxes = page.locator(".c-composer");
  assert.equal(await boxes.count(), 2);
  const styles = await boxes.evaluateAll((els) =>
    els.map((el) =>
      [
        el,
        el.querySelector("textarea"),
        el.querySelector(".c-composer-bar"),
        el.querySelector("button"),
      ].map((node) => {
        if (!node) throw new Error("Missing composer part");
        const s = getComputedStyle(node);
        return [
          s.backgroundColor,
          s.color,
          s.font,
          s.border,
          s.padding,
          s.gap,
          s.borderRadius,
          s.width,
          s.height,
        ];
      }),
    ),
  );
  assert.deepEqual(styles[0], styles[1]);
  for (const box of await boxes.all()) {
    const input = box.locator("textarea");
    await input.fill("Review the tests");
    const action = box.locator("button");
    const ink = await action.evaluate((el) => getComputedStyle(el).color);
    assert.equal(
      await action.locator("[data-send] .mark").evaluate((el) => getComputedStyle(el).color),
      ink,
    );
    await input.press("Shift+Enter");
    assert.match(await input.inputValue(), /\n/u);
    await input.press("Enter");
    assert.equal(await input.getAttribute("readonly"), "");
    await box.getByRole("button", { name: "Stop" }).click();
    assert.match(await input.inputValue(), /Review the tests/u);
  }
  const input = boxes.first().locator("textarea");
  await input.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  assert.equal(await input.getAttribute("readonly"), null);
  await page.locator("#simulation").selectOption("failed");
  await input.press("Enter");
  assert.match(await input.inputValue(), /Review the tests/u);
  assert.match(await boxes.first().locator("output").innerText(), /failed/u);
  await page.locator("#simulation").selectOption("done");
  await input.press("Enter");
  assert.equal(await input.inputValue(), "");
  for (const label of ["Failed", "Stopped", "Passed", "Skipped"]) {
    await page.locator("#outcome").selectOption({ label });
    assert.equal(
      await page.locator("#review-result").innerText(),
      await page.locator("#verdict").innerText(),
    );
  }
  assert.match(await page.locator("#transcript").innerText(), /No command ran/u);
  await page.locator("#open-review").click();
  await page.keyboard.press("Escape");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "open-review");
}

/** @param {import("@playwright/test").Page} page */
async function exerciseControls(page) {
  await page.locator("#density").check();
  await page.locator("#sample-save").click();
  assert.equal(await page.locator("#sample-name").getAttribute("aria-invalid"), "true");
  const input = page.locator("#sample-name");
  await input.fill("   ");
  assert.equal(await input.getAttribute("aria-invalid"), "true");
  await input.fill("Handbook");
  await input.press("Tab");
  assert.equal(await input.getAttribute("aria-invalid"), null);
  assert.match(await page.locator("#field-note").innerText(), /Choose a name/u);
  await page.locator("#sample-save").click();
  assert.match(await page.locator("#field-note").innerText(), /created/u);
  for (const label of ["Table", "List"]) {
    await page.locator("#view").selectOption({ label });
    await page.locator("#filter").fill("no matches");
    await page.locator("#refresh").selectOption({ label: "Failed" });
    assert.equal(await page.locator("#items").isVisible(), false);
    assert.match(await page.locator("#result").innerText(), /Refresh failed. No matches. Clear/u);
    await page.locator("#retry").click();
    assert.equal(await page.locator("#filter").inputValue(), "no matches");
    assert.match(await page.locator("#result").innerText(), /^No matches/u);
    await page.locator("#clear").click();
  }
  await page.locator("#view").selectOption({ label: "List" });
  assert.equal(await page.locator("#items li:visible").count(), 2);
  await page.locator("#refresh").selectOption({ label: "Failed" });
  await page.locator("#retry").click();
  assert.equal(await page.locator("#result").innerText(), "2 Pods");
  await page.locator("#view").selectOption({ label: "Table" });
}

/** @param {import("@playwright/test").Page} page */
async function narrowComposer(page) {
  const name = "Local model with a long display name for repository checks";
  const layouts = await page.locator(".c-composer").evaluateAll(
    (forms, label) =>
      forms.map((form) => {
        const model = form.querySelector("select");
        const button = form.querySelector("button");
        if (!model || !button) throw new Error("Missing composer action");
        model.options[0].text = label;
        model.dispatchEvent(new window.Event("change"));
        const picker = model.getBoundingClientRect();
        const action = button.getBoundingClientRect();
        return {
          label: model.title,
          width: picker.width,
          action: action.width,
          wrapped: action.top >= picker.bottom,
          fits: form.scrollWidth <= form.clientWidth,
        };
      }),
    name,
  );
  assert.deepEqual(layouts[0], layouts[1]);
  assert.equal(layouts[0].label, name);
  assert.ok(layouts[0].wrapped && layouts[0].fits && layouts[0].width > layouts[0].action);
}

/** @param {import("@playwright/test").Page} page */
async function modelsLayout(page) {
  for (const lang of ["en", "de"]) {
    await page.locator('[data-lang-set="' + lang + '"]').click();
    for (const width of [320, 480, 768, 920, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      const broken = await page.locator(".sm, .sm-dlg-wrap").evaluateAll((figures) =>
        figures
          .filter((figure) => {
            const bounds = figure.getBoundingClientRect();
            return Array.from(figure.querySelectorAll("*")).some((node) => {
              const rect = node.getBoundingClientRect();
              return (
                node.clientWidth > 0 &&
                (node.scrollWidth > node.clientWidth + 1 ||
                  rect.left < bounds.left - 1 ||
                  rect.right > bounds.right + 1)
              );
            });
          })
          .map((figure) => figure.id),
      );
      assert.deepEqual(broken, [], lang + " at " + width);
      const overlap = await page.locator(".sm-checks > *").evaluateAll((checks) => {
        const rects = checks.map((check) => check.getBoundingClientRect());
        return rects.some((a, i) =>
          rects
            .slice(i + 1)
            .some(
              (b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom,
            ),
        );
      });
      assert.equal(overlap, false);
    }
  }
}

/** @param {import("@playwright/test").Page} page */
async function exerciseGauges(page) {
  for (const gauge of await page.locator(".c-speed:has(button)").all()) {
    const button = gauge.locator("button");
    const detail = gauge.getByRole("tooltip", { includeHidden: true });
    assert.equal(await detail.isVisible(), false);
    await gauge.locator("..").locator("button").first().focus();
    await page.keyboard.press("Tab");
    assert.equal(await detail.isVisible(), true);
    await page.keyboard.press("Escape");
    assert.equal(await detail.isVisible(), false);
    assert.equal(await button.evaluate((el) => el.matches(":focus")), true);
    await page.keyboard.press("Tab");
    await page.keyboard.press("Shift+Tab");
    assert.equal(await detail.isVisible(), true);
    await page.keyboard.press("Tab");
    assert.equal(await detail.isVisible(), false);
    await button.tap();
    assert.equal(await detail.isVisible(), true);
    await button.tap();
    assert.equal(await detail.isVisible(), false);
    await button.tap();
    await page.locator("#speed h2").tap();
    assert.equal(await detail.isVisible(), false);
  }
}

/** @param {import("@playwright/test").Page} page
 * @param {string} name */
async function exercisePage(page, name) {
  if (name === "workspace") await exerciseComposer(page);
  if (name === "messages") {
    const status = page.locator("#mock-wb-error .st");
    assert.equal((await status.textContent())?.trim(), "Failed");
    await page.locator('[data-lang-set="de"]').click();
    assert.equal((await status.textContent())?.trim(), "Fehlgeschlagen");
    await page.locator('[data-lang-set="en"]').click();
  }
  if (name === "controls") await exerciseControls(page);
  if (name === "guide")
    await page
      .locator("details")
      .evaluateAll((nodes) => nodes.forEach((node) => node.setAttribute("open", "")));
  if (name === "tokens") {
    const failed = await page.evaluate(() => window.referenceContrastFailures);
    assert.deepEqual(failed, []);
  }
  if (name === "components") await exerciseGauges(page);
}

test("reference interactions, keyboard, contrast and reflow", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const name of pages) {
    for (const theme of ["dark", "light"]) {
      await t.test(name + " " + theme, async () => {
        const page = await visit(browser, name, theme);
        try {
          await exercisePage(page, name);
          await accessibility(page);
          if (name === "settings-models") await modelsLayout(page);
          if (name === "workspace") await narrowComposer(page);
        } finally {
          await page.close();
        }
      });
    }
  }
});
