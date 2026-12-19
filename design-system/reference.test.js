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

test("the catalogue distinguishes deployed names from reference-only proposals", () => {
  /** @type {{compileProductDesignTokens(root: string): string}} */
  const product = createRequire(import.meta.url)("../packages/keiko-ui/design-tokens.mjs");
  const deployed = new Set();
  const documented = new Set();
  const collect = (/** @type {string} */ css, /** @type {Set<string>} */ target) => {
    postcss.parse(css).walkDecls((decl) => {
      if (decl.prop.startsWith("--")) target.add(decl.prop);
    });
  };
  collect(product.compileProductDesignTokens(here + "/.."), deployed);
  collect(read("../packages/keiko-ui/src/app/globals.css"), deployed);
  for (const sheet of sheets) collect(read(sheet), documented);
  const seen = new Set();
  for (const [, marker, name] of read("tokens.html").matchAll(
    /<code( data-reference-only)?>(--[\w-]+)</gu,
  )) {
    assert.equal(Boolean(marker), !deployed.has(name), name);
    assert.ok(!seen.has(name), name);
    seen.add(name);
  }
  assert.deepEqual(seen, new Set([...deployed, ...documented]));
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
  const wrongScheme = await page
    .locator("html, input, select, textarea")
    .evaluateAll(
      (nodes, appearance) =>
        nodes
          .filter((node) => getComputedStyle(node).colorScheme !== appearance)
          .map((node) => node.id || node.tagName),
      theme,
    );
  assert.deepEqual(wrongScheme, []);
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
async function compareComposer(page) {
  const browser = page.context().browser();
  if (!browser) throw new Error("Missing browser");
  const theme = await page.locator("html").getAttribute("data-theme");
  const spec = await browser.newPage({ reducedMotion: "reduce" });
  await spec.addInitScript(
    (value) => localStorage.setItem("keiko-ds-theme", value),
    theme ?? "dark",
  );
  try {
    await spec.goto(new globalThis.URL("components.html", page.url()).href);
    await spec.evaluate(() => document.fonts.ready);
    const boxes = page.locator(".c-composer");
    assert.equal(await boxes.count(), 2);
    for (const draft of await boxes.locator("textarea").all()) await draft.fill("Test");
    await page.locator("h1").click();
    /** @param {import("@playwright/test").Locator} box */
    const parts = (box) =>
      box.evaluate((el) =>
        [el, ...el.querySelectorAll("textarea, .c-composer-bar, button")].map((node) => {
          const s = getComputedStyle(node);
          return [
            node.className,
            node.querySelector(".ico")?.getAttribute("data-licon"),
            s.backgroundColor,
            s.color,
            s.font,
            s.border,
            s.padding,
            s.gap,
            s.borderRadius,
            node.matches("button") ? [s.width, s.height] : null,
          ];
        }),
      );
    const expected = await parts(spec.locator("#composer .c-composer"));
    for (const box of await boxes.all()) assert.deepEqual(await parts(box), expected);
  } finally {
    await spec.close();
  }
}

/** @param {import("@playwright/test").Page} page */
async function exerciseComposer(page) {
  await compareComposer(page);
  const boxes = page.locator(".c-composer");
  for (const box of await boxes.all()) {
    const input = box.locator("textarea");
    await input.fill("Review the tests");
    const action = box.locator(".c-composer-send");
    await box.locator(".cmpModelChip").click();
    await page.getByRole("button", { name: "Clear selection" }).click();
    await box.locator(".c-composer-send:disabled").waitFor();
    await box.locator(".cmpModelChip").click();
    await page.locator("#models").getByRole("button", { name: "Local model", exact: true }).click();
    await box.locator(".c-composer-send:enabled").waitFor();
    const ink = await action.evaluate((el) => getComputedStyle(el).color);
    assert.equal(await action.locator(".ico").evaluate((el) => getComputedStyle(el).color), ink);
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
  for (const box of await boxes.all()) {
    const draft = box.locator("textarea");
    const alert = box.getByRole("alert");
    const status = box.getByRole("status");
    assert.equal((await alert.textContent())?.trim(), "");
    await page.locator("#simulation").selectOption("failed");
    await draft.press("Enter");
    assert.match(await draft.inputValue(), /Review the tests/u);
    assert.match(await alert.innerText(), /Connection failed/u);
    assert.equal((await status.textContent())?.trim(), "");
    await draft.fill("Try again");
    assert.equal((await alert.textContent())?.trim(), "");
    assert.match(await status.innerText(), /Enter sends/u);
    await page.locator("#simulation").selectOption("done");
    await draft.press("Enter");
    assert.equal(await draft.inputValue(), "");
    assert.match(await status.innerText(), /Delivered/u);
    assert.equal((await alert.textContent())?.trim(), "");
  }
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
async function badgeLevels(page) {
  const values = await page.locator("#badges .c-badge").evaluateAll((nodes) =>
    nodes.map((node) => {
      const dot = node.querySelector(".dot");
      if (!dot) throw new Error("Missing badge mark");
      const style = getComputedStyle(node);
      return {
        label: node.textContent.trim(),
        surface: [style.backgroundColor, style.color, style.borderColor],
        mark: getComputedStyle(dot).backgroundColor,
      };
    }),
  );
  assert.deepEqual(
    values.map((value) => value.label),
    ["Connected", "Needs review", "Running", "Failed", "Idle"],
  );
  for (const value of values.slice(0, 3)) assert.deepEqual(value.surface, values[4].surface);
  assert.notDeepEqual(values[3].surface, values[4].surface);
  assert.equal(new Set(values.map((value) => value.mark)).size, values.length);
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
    await page.locator("#refresh").selectOption({ label: "Loading" });
    assert.match(await page.locator("#result").innerText(), /Refreshing. No matches. Clear/u);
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
  for (const chip of await page.locator(".cmpModelChip").all()) {
    await chip.click();
    await page.locator("#models").getByRole("button", { name, exact: true }).click();
    await chip.getByText(name, { exact: true }).waitFor();
  }
  const layouts = await page.locator(".c-composer").evaluateAll((forms) =>
    forms.map((form) => {
      const model = form.querySelector("button.cmpModelChip");
      const button = form.querySelector(".c-composer-send");
      if (!(model instanceof window.HTMLButtonElement) || !button)
        throw new Error("Missing composer action");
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
  );
  assert.deepEqual(layouts[0], layouts[1]);
  assert.equal(layouts[0].label, name);
  assert.ok(layouts[0].wrapped && layouts[0].fits && layouts[0].width > layouts[0].action);
}

/** @param {import("@playwright/test").Page} page */
async function modelsLayout(page) {
  for (const lang of ["de", "en"]) {
    await page.locator('[data-lang-set="' + lang + '"]').click();
    assert.equal(
      await page.locator("#mock-overview").getAttribute("aria-label"),
      lang === "en" ? "Settings, Models tab" : "Einstellungen, Registerkarte Modelle",
    );
    assert.equal(
      await page.locator("#mock-details [data-label]").first().getAttribute("aria-label"),
      lang === "en" ? "More actions for qwen3-32b" : "Weitere Aktionen für qwen3-32b",
    );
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

/** @param {import("@playwright/test").Page} page */
async function gaugeHover(page) {
  await page.setViewportSize({ width: 320, height: 900 });
  const button = page.locator(".c-speed-face").first();
  const tip = page.locator("#sp-t1");
  await button.scrollIntoViewIfNeeded();
  const bounds = await button.boundingBox();
  assert.ok(bounds);
  await page.mouse.move(bounds.x + 180, bounds.y + 15);
  assert.equal(await tip.isVisible(), false);
  await button.hover();
  await tip.hover();
  assert.equal(await tip.isVisible(), true);
  await page.mouse.move(bounds.x + 180, bounds.y + 15);
  assert.equal(await tip.isVisible(), false);
}

/** @param {import("@playwright/test").Page} page */
async function gaugeBounds(page) {
  for (const lang of ["de", "en"]) {
    await page.locator('[data-lang-set="' + lang + '"]').click();
    const speed = page.locator("#speed");
    assert.equal(
      await speed
        .getByRole("button", { name: lang === "en" ? "Attach" : "Anhängen", exact: true })
        .count(),
      4,
    );
    assert.equal(
      await speed
        .getByRole("button", { name: lang === "en" ? "Send" : "Senden", exact: true })
        .count(),
      4,
    );
    assert.equal(
      await speed
        .getByRole("img", {
          name: lang === "en" ? "Context used: 38 percent" : "Kontext genutzt: 38 Prozent",
        })
        .count(),
      3,
    );
    for (const width of [320, 900, 901, 980, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      for (const face of await page.locator(".c-speed-face").all()) {
        await face.focus();
        await page.keyboard.press("Tab");
        await page.keyboard.press("Shift+Tab");
        const tip = face.locator("..").locator(".c-speed-tip");
        assert.ok(await tip.isVisible());
        const fits = await tip.evaluate((node) => {
          const stage = node.closest(".sp-stage")?.getBoundingClientRect();
          const rect = node.getBoundingClientRect();
          return (
            stage &&
            rect.left >= stage.left &&
            rect.right <= stage.right &&
            rect.left >= 0 &&
            rect.right <= window.innerWidth &&
            node.scrollWidth <= node.clientWidth
          );
        });
        assert.ok(fits, lang + " at " + width);
        await page.keyboard.press("Escape");
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
      }
    }
  }
}

/** @param {import("@playwright/test").Page} page */
async function exerciseSchedule(page) {
  const day = page.getByRole("spinbutton", { name: "Day" });
  const month = page.getByRole("spinbutton", { name: "Month" });
  const year = page.getByRole("spinbutton", { name: "Year" });
  const calendar = page.locator("#calendar");
  await day.press("ArrowUp");
  assert.equal(await day.getAttribute("aria-valuenow"), "22");
  assert.equal(await calendar.inputValue(), "2026-06-22");
  await day.fill("31");
  assert.equal(await day.getAttribute("aria-invalid"), "true");
  assert.equal(await calendar.inputValue(), "");
  await calendar.fill("2028-02-29");
  assert.equal(await day.inputValue(), "29");
  assert.equal(await month.inputValue(), "2");
  assert.equal(await year.inputValue(), "2028");
  assert.equal(await day.getAttribute("aria-invalid"), "false");
  await year.press("ArrowUp");
  assert.match(await page.locator("#schedule-note").innerText(), /exists in this month/u);
  await day.press("ArrowDown");
  assert.equal(await calendar.inputValue(), "2029-02-28");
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
    const filter = page.locator("#availability");
    await filter.selectOption("reference");
    assert.ok(await page.getByText("--control-edge", { exact: true }).isVisible());
    assert.ok(await page.getByText("--space-1", { exact: true }).isHidden());
    await filter.selectOption("product");
    assert.ok(await page.getByText("--control-edge", { exact: true }).isHidden());
    assert.ok(await page.getByText("--space-1", { exact: true }).isVisible());
    await filter.selectOption("all");
  }
  if (name === "inputs") await exerciseSchedule(page);
  if (name === "components") {
    await badgeLevels(page);
    await exerciseGauges(page);
    await gaugeHover(page);
    await gaugeBounds(page);
  }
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
