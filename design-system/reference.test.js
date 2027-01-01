// Run from the repository root with node --test design-system/reference.test.js.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { chromium } from "@playwright/test";
import { chromiumTest as test } from "./test-engines.js";
import { chooseReferenceOption } from "./select-test-support.js";
import { createRequire } from "node:module";
import postcss from "postcss";
import { auditPalette } from "./audit-palette.js";

const here = import.meta.dirname;
/** @param {string} file */
const read = (file) => readFileSync(new globalThis.URL(file, import.meta.url), "utf8");
const sheets = readdirSync(here).filter((name) => name.endsWith(".css"));
const pages = readdirSync(here)
  .filter((name) => name.endsWith(".html"))
  .map((name) => name.slice(0, -5));

// Y from the Oklab inverse transform. Compare the actual theme values without layout.
/**
 * @param {string} token
 * @param {boolean} light
 */
function tokenColour(token, light) {
  const tokens = read("keiko-tokens.css");
  const source = light ? tokens.split('[data-theme="light"] {')[1] : tokens;
  const value = source.split("--" + token + ":")[1]?.split(";")[0];
  const components = value?.match(/oklch\(\s*([0-9.]+) ([0-9.]+) ([0-9.]+)/u);
  assert.ok(components, token);
  return components.slice(1).map(Number);
}

/** @param {string} token */
function luminance(token, light = false, hover = 0) {
  const [level, saturation, hue] = tokenColour(token, token === "accent" ? false : light);
  const [endLevel, endSaturation, endHue] = tokenColour("fg", light);
  // The hue of the foreground only matters while mixing towards it.
  if (hover !== 0) assert.equal(hue, endHue);
  const l = level + (endLevel - level) * hover;
  const chroma = saturation + (endSaturation - saturation) * hover;
  const a = chroma * Math.cos((hue * Math.PI) / 180);
  const b = chroma * Math.sin((hue * Math.PI) / 180);
  return (
    -0.0405757452 * (l + 0.3963377774 * a + 0.2158037573 * b) ** 3 +
    1.1122868294 * (l - 0.1055613458 * a - 0.0638541728 * b) ** 3 -
    0.0717110667 * (l - 0.0894841775 * a - 1.291485548 * b) ** 3
  );
}

/**
 * @param {string} foreground
 * @param {string} background
 */
function tokenContrast(foreground, background, light = false) {
  const ink = luminance(foreground, light);
  const fill = luminance(background, light);
  return (Math.max(ink, fill) + 0.05) / (Math.min(ink, fill) + 0.05);
}

test("primary buttons retain label contrast through light and dark hover transitions", () => {
  const aliases = read("keiko-semantic-tokens.css");
  assert.match(aliases, /--button-primary-text: var\(--ink-inverse\)/u);
  const hover = aliases.match(
    /--button-primary-surface-hover:\s*color-mix\(in oklch, var\(--accent\) (\d+)%, var\(--fg\)\)/u,
  );
  assert.ok(hover, "The hover surface must follow the same foreground as the resting fill");
  const weight = 1 - Number(hover[1]) / 100;
  for (const light of [false, true]) {
    const ink = luminance("ink-inverse", light);
    for (let step = 0; step <= 20; step += 1) {
      const fill = luminance("accent", light, (weight * step) / 20);
      assert.ok((fill + 0.05) / (ink + 0.05) >= 4.5);
    }
  }
});

test("the row menu trigger stays legible at rest in both themes", () => {
  const button = read(
    "../packages/keiko-ui/src/app/components/desktop/widgets/shared/Button.module.css",
  );
  assert.match(button, /\.cmpButton_ghost\s*\{[^}]*color: var\(--action-tertiary-text\)/u);
  assert.match(read("keiko-semantic-tokens.css"), /--action-tertiary-text: var\(--fg-muted\)/u);
  for (const light of [false, true]) {
    for (const surface of ["card", "card-2"]) {
      assert.ok(tokenContrast("fg-muted", surface, light) >= 4.5);
    }
  }
});

test("model cards separate rows while preserving readable notes", () => {
  const css = read(
    "../packages/keiko-ui/src/app/components/desktop/widgets/panels/ModelSettings.module.css",
  );
  assert.match(css, /\.cmpModelList\s*\{[^}]*--border-strong[^}]*--surface-inset/u);
  assert.match(css, /\.cmpModelGroup \+ \.cmpModelGroup\s*\{[^}]*--border-strong/u);
  assert.match(css, /\.cmpModelRowNote\s*\{[^}]*--text-secondary/u);
  for (const light of [false, true]) {
    assert.ok(tokenContrast("fg-muted", "inset", light) >= 4.5);
    assert.ok(
      tokenContrast("line-strong", "inset", light) > tokenContrast("line-soft", "inset", light),
    );
  }
});

test("reference pages inherit the index content column", () => {
  for (const name of ["guide", "controls", "workspace", "tokens", "index"]) {
    assert.match(read(name + ".html"), /<main class="main"/u);
    assert.match(read(name + ".html"), /class="phero"/u);
  }
  assert.doesNotMatch(read("reference.css"), /\.book \.main\s*\{[^}]*max-(?:inline-size|width)/u);
});

test("speed gauge examples use the Lift glyph stroke", () => {
  const stroke = read("lift-glyphs.js").match(/stroke-width="([0-9.]+)"/u)?.[1];
  assert.ok(stroke);
  const width = read("components.css").match(
    /\.c-speed svg\s*\{[^}]*stroke-width: ([0-9.]+);/u,
  )?.[1];
  assert.equal(width, stroke);
  const gauges = read("components.html").matchAll(
    /<svg\b[^>]*stroke-width="([0-9.]+)"[^>]*>\s*<path class="dial"/gu,
  );
  const widths = Array.from(gauges, (match) => match[1]);
  assert.ok(widths.length > 0);
  for (const inline of widths) assert.equal(inline, stroke);
});

test("speed gauge track uses readable secondary ink", () => {
  assert.match(read("components.css"), /\.c-speed \.dial\s*\{\s*stroke: var\(--text-secondary\)/u);
});

test("the normal audit colours follow canonical tokens even under OS high contrast", async () => {
  assert.equal(
    read("audit-palette.generated.css"),
    await auditPalette(),
    "Run node design-system/audit-palette.js",
  );
  for (const name of pages) {
    const markup = read(name + ".html");
    if (markup.includes("a11y-measure.js"))
      assert.ok(markup.includes("audit-palette.generated.css"), name);
  }
});

/** @param {import("@playwright/test").Locator} button */
async function dangerHoverContrast(button) {
  await button.hover();
  return button.evaluate((element) => {
    const style = getComputedStyle(element);
    const theme = document.documentElement.dataset.theme;
    if (theme === undefined) throw new Error("Missing theme for danger hover measurement");
    return window.KeikoA11y.measure({
      fg: style.color,
      bg: style.backgroundColor,
      base: "var(--surface-primary)",
      min: 4.5,
    }).ratios[theme];
  });
}

test("the hovered danger button stays readable on its confirmation card", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const theme of ["dark", "light"]) {
    const page = await visit(browser, "components", theme);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.addScriptTag({ path: here + "/a11y-measure.js" });
    const button = page.locator("#buttons .c-btn--danger");
    const reference = await dangerHoverContrast(button);
    assert.ok(reference >= 4.5, theme + " reference danger hover ratio: " + reference);
    await page.addStyleTag({
      path:
        here + "/../packages/keiko-ui/src/app/components/desktop/widgets/shared/Button.module.css",
    });
    await button.evaluate((element) => {
      element.setAttribute("class", "cmpButton cmpButton_danger");
    });
    const product = await dangerHoverContrast(page.locator("#buttons .cmpButton_danger"));
    assert.ok(product >= 4.5, theme + " product danger hover ratio: " + product);
    await page.close();
  }
});

test("the catalogue distinguishes deployed names from reference-only proposals", () => {
  /** @type {{compileProductDesignTokens(root: string): string}} */
  const product = createRequire(import.meta.url)("../packages/keiko-ui/design-tokens.mjs");
  const deployed = new Set();
  const scoped = new Set();
  const documented = new Set();
  const collect = (/** @type {string} */ css, /** @type {Set<string>} */ target) => {
    postcss.parse(css).walkDecls((decl) => {
      if (decl.prop.startsWith("--")) target.add(decl.prop);
    });
  };
  collect(product.compileProductDesignTokens(here + "/.."), deployed);
  for (const pkg of ["keiko-ui", "keiko-editor"]) {
    const base = "../packages/" + pkg + "/src/";
    for (const file of readdirSync(here + "/" + base, { recursive: true, encoding: "utf8" })) {
      if (file.endsWith(".css")) collect(read(base + file), scoped);
    }
  }
  for (const name of deployed) scoped.delete(name);
  for (const sheet of sheets) collect(read(sheet), documented);
  const seen = new Set();
  for (const [, marker, name] of read("tokens.html").matchAll(
    /<code( data-reference-only| data-component-only)?>(--[\w-]+)</gu,
  )) {
    const expected = deployed.has(name)
      ? undefined
      : scoped.has(name)
        ? " data-component-only"
        : " data-reference-only";
    assert.equal(marker, expected, name);
    assert.ok(!seen.has(name), name);
    seen.add(name);
  }
  assert.deepEqual(seen, new Set([...deployed, ...scoped, ...documented]));
  const additions = seen.size - deployed.size - scoped.size;
  assert.ok(
    read("AUDIT.md").includes(
      `The current catalogue lists ${seen.size} names across ${deployed.size} compiled bindings, ${scoped.size} component names and ${additions} reference additions.`,
    ),
  );
});

test("surface inventory includes every window and presentation file exactly once", () => {
  const sources = readdirSync(here + "/surfaces")
    .map((name) => read("surfaces/" + name))
    .join("\n");
  const paths = Array.from(
    sources.matchAll(/\]\(\.\.\/\.\.\/(packages\/[^)]+)\)/gu),
    (match) => match[1],
  );
  assert.equal(new Set(paths).size, paths.length);
  for (const path of paths) assert.ok(existsSync(here + "/../" + path), path);
  for (const [area, marker] of [
    ["debug", ":scope .keiko-debug-breakpoint"],
    ["workbench", "diagram theme"],
    ["evidence", "BACK_TO_CHAT_HIGHLIGHT_MS"],
  ]) {
    assert.ok(read("inventory/" + area + ".txt").includes(marker), marker);
  }
  const registry = read(
    "../packages/keiko-ui/src/app/components/desktop/windows/WindowsRegistry.ts",
  );
  const union = registry.split("export type WindowType =")[1].split(";\n")[0];
  for (const match of union.matchAll(/\| "([a-zA-Z]+)"/gu))
    assert.ok(read("AUDIT.md").includes("`" + match[1] + "`"), match[1]);
  const unlisted = [];
  for (const pkg of ["keiko-ui", "keiko-editor"]) {
    const root = "packages/" + pkg + "/src/";
    for (const name of readdirSync(here + "/../" + root, { recursive: true, encoding: "utf8" })) {
      const path = name.replaceAll("\\", "/");
      if (
        !/\.(?:tsx|css)$/u.test(path) ||
        /\.test\.|TestSupport|test-harness|test-utils\//u.test(path)
      )
        continue;
      if (!paths.includes(root + path)) unlisted.push(root + path);
    }
  }
  assert.deepEqual(
    unlisted.sort(),
    [],
    "Update the surface guides for these paths: " + unlisted.join(", "),
  );
});

/** @param {import("@playwright/test").Browser} browser
 * @param {string} name
 * @param {string} theme
 * @param {boolean} [hasTouch] */
async function visit(browser, name, theme, hasTouch = name === "components") {
  const page = await browser.newPage({
    viewport: { width: 1280, height: 960 },
    reducedMotion: "reduce",
    hasTouch,
  });
  page.setDefaultTimeout(5000);
  await page.addInitScript((value) => localStorage.setItem("keiko-ds-theme", value), theme);
  if (name === "tokens" || name === "a11y-audit") {
    await page.addInitScript(() => {
      window.paletteWrites = 0;
      new window.MutationObserver((records) => {
        window.paletteWrites += records.length;
      }).observe(document, {
        subtree: true,
        attributes: true,
        attributeFilter: ["data-theme", "data-hc"],
      });
    });
  }
  await page.goto(new globalThis.URL(name + ".html", import.meta.url).href);
  if (name === "tokens" || name === "a11y-audit") {
    const writes = await page.evaluate(() => window.paletteWrites);
    assert.ok(writes <= 14, name + " palette writes on load: " + writes);
  }
  await page.evaluate(() => document.fonts.ready);
  assert.equal(await page.locator("html").getAttribute("data-theme"), theme);
  const wrongScheme = await page
    .locator("html, input, keiko-select button, textarea")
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
async function checkContrastBatch(page) {
  const values = await page.evaluate(() => {
    const api = window.KeikoA11y;
    const cases = [
      { fg: "rgba(0,0,0,0.5)", bg: "rgba(255,255,255,0.5)", base: "white", min: 4.5 },
      { fg: "var(--text-primary)", bg: "var(--surface-primary)", min: 4.5 },
      { fg: "var(--missing-demo-token)", bg: "white", min: 3 },
    ];
    const root = document.documentElement;
    const before = [root.dataset.theme, root.dataset.hc];
    const batch = api.measureBatch(cases);
    const after = [root.dataset.theme, root.dataset.hc];
    return { before, after, batch, separate: cases.map((pair) => api.measure(pair)) };
  });
  assert.deepEqual(values.after, values.before);
  assert.deepEqual(values.batch, values.separate);
  assert.ok(values.batch[0].min > 3.9 && values.batch[0].min < 4.1);
  assert.equal(values.batch[2].unresolved, true);
  assert.equal(values.batch[2].pass, false);
  assert.ok(Number.isNaN(values.batch[2].min));
}

/** @param {import("@playwright/test").Page} page */
async function checkContrastAndSemantics(page) {
  const failures = await page.evaluate(async () => {
    const results = await window.axe.run({
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] },
    });
    return results.violations.map((v) => [v.id, v.nodes.map((n) => n.target)]);
  });
  assert.deepEqual(failures, []);
}

/** @param {import("@playwright/test").Page} page */
async function accessibility(page) {
  await page.addScriptTag({ path: createRequire(import.meta.url).resolve("axe-core/axe.min.js") });
  await checkContrastAndSemantics(page);
  await page.setViewportSize({ width: 320, height: 800 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
}

/** @param {import("@playwright/test").Page} page */
async function compareComposer(page) {
  const browser = page.context().browser();
  if (!browser) throw new Error("Missing browser");
  const theme = await page.locator("html").getAttribute("data-theme");
  const hasTouch = await page.evaluate(() => window.matchMedia("(pointer: coarse)").matches);
  const spec = await browser.newPage({ reducedMotion: "reduce", hasTouch });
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
        [el, ...el.querySelectorAll("textarea, .c-composer-bar, .c-composer-bar button")].map(
          (node) => {
            const s = getComputedStyle(node);
            const icon = node.querySelector(":scope > .ico");
            const glyph = icon instanceof window.HTMLElement ? icon.dataset.licon : undefined;
            return [
              node.className,
              glyph ?? node.querySelector(":scope > svg path")?.getAttribute("d"),
              s.backgroundColor,
              s.color,
              s.font,
              s.border,
              s.padding,
              s.gap,
              s.borderRadius,
              node.matches("button") ? [s.width, s.height] : null,
            ];
          },
        ),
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
  await primaryHover(page, ".c-composer-send");
  const boxes = page.locator(".c-composer");
  for (const box of await boxes.all()) {
    const input = box.locator("textarea");
    await input.fill("Review the tests");
    const action = box.locator(".c-composer-send");
    await box.locator(".cmpModelChip").click();
    await page.getByRole("button", { name: "Clear selection" }).click();
    await box.locator(".c-composer-send:disabled").waitFor();
    await box.getByRole("button", { name: "Attach", exact: true }).click();
    const remove = box.getByRole("button", { name: "Remove notes.txt" });
    assert.ok(await remove.isVisible());
    assert.match(
      await box.getByRole("status").innerText(),
      /One sample file attached.*Choose a model/u,
    );
    await input.selectText();
    await box.getByRole("button", { name: "Dictate" }).click();
    const dictated = await input.inputValue();
    assert.match(dictated, /Review the tests Explain the latest change/u);
    await input.press("ControlOrMeta+z");
    assert.equal(await input.inputValue(), "Review the tests");
    await input.press("ControlOrMeta+Shift+z");
    assert.equal(await input.inputValue(), dictated);
    assert.match(await box.getByRole("status").innerText(), /Choose a model/u);
    await input.fill("Review the tests");
    assert.ok(await remove.isVisible());
    await remove.click();
    assert.ok(await input.evaluate((el) => el === document.activeElement));
    await box.getByRole("button", { name: "Attach", exact: true }).click();
    await box.locator(".cmpModelChip").click();
    await page.locator("#models").getByRole("button", { name: "Local model", exact: true }).click();
    await box.locator(".c-composer-send:enabled").waitFor();
    const ink = await action.evaluate((el) => getComputedStyle(el).color);
    assert.equal(await action.locator(".ico").evaluate((el) => getComputedStyle(el).color), ink);
    await input.press("Shift+Enter");
    assert.match(await input.inputValue(), /\n/u);
    await input.press("Enter");
    assert.equal(await input.getAttribute("readonly"), "");
    assert.ok(await remove.isDisabled());
    await box.getByRole("button", { name: "Stop" }).click();
    assert.ok(await remove.isEnabled());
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
    await chooseReferenceOption(page.locator("#simulation"), "failed");
    await draft.press("Enter");
    assert.match(await draft.inputValue(), /Review the tests/u);
    assert.match(await alert.innerText(), /Connection failed/u);
    assert.equal((await status.textContent())?.trim(), "");
    const remove = box.getByRole("button", { name: "Remove notes.txt" });
    assert.ok(await remove.isVisible());
    await draft.fill("Try again");
    assert.equal((await alert.textContent())?.trim(), "");
    assert.match(await status.innerText(), /Enter sends/u);
    await chooseReferenceOption(page.locator("#simulation"), "done");
    await draft.press("Enter");
    assert.equal(await draft.inputValue(), "");
    assert.match(await status.innerText(), /Delivered/u);
    assert.ok(await remove.isHidden());
    assert.equal((await alert.textContent())?.trim(), "");
  }
  for (const label of ["Failed", "Stopped", "Passed", "Skipped"]) {
    await chooseReferenceOption(page.locator("#outcome"), label);
    assert.equal(
      await page.locator("#review-result").innerText(),
      await page.locator("#verdict").innerText(),
    );
  }
  assert.match(await page.locator("#transcript").innerText(), /No command ran/u);
  await checkDialogs(page);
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
  await primaryHover(page, "#sample-save");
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
    await chooseReferenceOption(page.locator("#view"), label);
    await page.locator("#filter").fill("no matches");
    await chooseReferenceOption(page.locator("#refresh"), "Loading");
    assert.match(await page.locator("#result").innerText(), /Refreshing. No matches. Clear/u);
    await chooseReferenceOption(page.locator("#refresh"), "Failed");
    assert.equal(await page.locator("#items").isVisible(), false);
    assert.match(await page.locator("#result").innerText(), /Refresh failed. No matches. Clear/u);
    await page.locator("#retry").click();
    assert.equal(await page.locator("#filter").inputValue(), "no matches");
    assert.match(await page.locator("#result").innerText(), /^No matches/u);
    await page.locator("#clear").click();
  }
  await chooseReferenceOption(page.locator("#view"), "List");
  assert.equal(await page.locator("#items li:visible").count(), 2);
  await chooseReferenceOption(page.locator("#refresh"), "Failed");
  await page.locator("#retry").click();
  assert.equal(await page.locator("#result").innerText(), "2 Pods");
  await chooseReferenceOption(page.locator("#view"), "Table");
}

/** @param {import("@playwright/test").Page} page */
async function narrowComposer(page) {
  const name = "Local model with a long display name for repository checks";
  for (const chip of await page.locator(".cmpModelChip").all()) {
    await chip.click();
    await page.locator("#models").getByRole("button", { name, exact: true }).click();
    await chip.getByText(name, { exact: true }).waitFor();
    await chip.click();
    assert.equal(await page.locator("#models button[aria-pressed=true]:focus").innerText(), name);
    await page.keyboard.press("Escape");
    assert.ok(await chip.evaluate((el) => el.matches(":focus")));
    await page.mouse.move(0, 0);
    const tooltip = page.getByRole("tooltip");
    if (await tooltip.isVisible()) await page.keyboard.press("Escape");
    assert.ok(await tooltip.isHidden());
    await chip.hover();
    assert.equal(await tooltip.innerText(), name);
    await page.keyboard.press("Escape");
    assert.ok(await tooltip.isHidden());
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
        label: model.dataset.referenceTip,
        width: picker.width,
        action: action.width,
        oneRow: action.top < picker.bottom && action.bottom > picker.top,
        fits: form.scrollWidth <= form.clientWidth,
      };
    }),
  );
  assert.deepEqual(layouts[0], layouts[1]);
  assert.equal(layouts[0].label, name);
  assert.ok(layouts[0].oneRow && layouts[0].fits && layouts[0].width > layouts[0].action);
}

/** @param {import("@playwright/test").Page} page */
async function modelsLayout(page) {
  assert.ok(await page.locator("#mock-details").evaluate((el) => el.hasAttribute("inert")));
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
    await button.focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Shift+Tab");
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
  const stage = await page.locator(".sp-stage").first().boundingBox();
  assert.ok(bounds && stage);
  const blank = stage.x + stage.width - 4;
  assert.ok(blank > bounds.x + bounds.width && blank < 320);
  await page.mouse.move(blank, bounds.y + bounds.height / 2);
  assert.equal(await tip.isVisible(), false);
  await button.hover();
  await tip.hover();
  assert.equal(await tip.isVisible(), true);
  await page.mouse.move(blank, bounds.y + bounds.height / 2);
  assert.equal(await tip.isVisible(), false);
}

/** @param {import("@playwright/test").Page} page
 * @param {number} width */
async function gaugeEdges(page, width) {
  await page.setViewportSize({ width, height: 550 });
  const face = page.locator('.sp-stage [data-level="moderate"] button');
  const tip = page.locator("#sp-t2");
  for (const y of [64, 470]) {
    await page.mouse.move(1, 1);
    await face.evaluate(
      (el, target) => window.scrollBy(0, el.getBoundingClientRect().top - target),
      y,
    );
    const dial = await face.boundingBox();
    assert.ok(dial);
    const x = dial.x + dial.width / 2;
    await page.mouse.move(x, dial.y + dial.height / 2);
    const rect = await tip.boundingBox();
    assert.ok(
      rect && rect.y >= 0 && rect.y + rect.height <= 550,
      "Tooltip outside viewport at " + width + " × 550",
    );
    await page.mouse.move(x, rect.y + rect.height / 2, { steps: 12 });
    assert.ok(await tip.isVisible());
    await page.keyboard.press("Escape");
  }
}

/** @param {import("@playwright/test").Page} page */
async function gaugeBounds(page) {
  const paths = await page
    .locator("#composer .cmpModelChip, #speed .sp-comp .cmpModelChip")
    .evaluateAll((buttons) =>
      buttons.map((button) =>
        Array.from(button.querySelectorAll("svg path"), (path) => path.getAttribute("d")),
      ),
    );
  assert.equal(paths.length, 5);
  for (const path of paths)
    assert.deepEqual(path, [
      "M12 3 L20 7.5 L20 16.5 L12 21 L4 16.5 L4 7.5 Z",
      "M12 12 L20 7.5 M12 12 L12 21 M12 12 L4 7.5",
    ]);
  for (const lang of ["de", "en"]) {
    await page.locator('[data-lang-set="' + lang + '"]').click();
    const speed = page.locator("#speed");
    assert.equal(
      await speed
        .getByRole("img", { name: lang === "en" ? "Attach" : "Anhängen", exact: true })
        .count(),
      4,
    );
    assert.equal(
      await speed
        .getByRole("img", { name: lang === "en" ? "Send" : "Senden", exact: true })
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
    for (const width of [320, 390, 900, 901, 980, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      const offsets = await speed.locator(".sp-tl").evaluateAll((titles) =>
        titles.map((title) => {
          const tile = title.closest(".sp-tile");
          if (!tile) throw new Error("Missing speed tile");
          const rect = title.getBoundingClientRect();
          return rect.top + rect.height / 2 - tile.getBoundingClientRect().top;
        }),
      );
      assert.equal(offsets.length, 4);
      assert.ok(Math.max(...offsets) - Math.min(...offsets) <= 1, lang + " at " + width);
      for (const stage of await speed.locator(".sp-stage").all()) {
        const blank = await stage.evaluate((node) => {
          const bar = node.querySelector(".sp-comp");
          if (!bar) throw new Error("Missing composer");
          const frame = node.getBoundingClientRect();
          const composer = bar.getBoundingClientRect();
          return composer.top - frame.top - (frame.bottom - composer.bottom);
        });
        assert.ok(blank <= 1, "Closed gauge reserves no extra space above the composer");
      }
      await gaugeEdges(page, width);
      await page.setViewportSize({ width, height: 900 });
      for (const face of await page.locator(".c-speed-face").all()) {
        const besideModel = await face.evaluate((node) => {
          const chip = node.closest(".sp-comp")?.querySelector(".cmpModelChip");
          if (!chip) return false;
          const model = chip.getBoundingClientRect();
          const dial = node.getBoundingClientRect();
          return dial.left >= model.right && dial.top < model.bottom && dial.bottom > model.top;
        });
        assert.ok(besideModel, "Gauge beside the model chip in " + lang + " at " + width);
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
  await calendar.focus();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  for (const key of "2029") await page.keyboard.press(key);
  await page.keyboard.press("Tab");
  assert.equal(await calendar.inputValue(), "2029-06-21");
  assert.equal(await year.inputValue(), "2029");
  assert.equal(await page.locator("#schedule-note").innerText(), "");
  await year.selectText();
  await year.pressSequentially("2026");
  await year.press("Tab");
  assert.equal(await calendar.inputValue(), "2026-06-21");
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
 * @param {string} state */
async function recoveryContent(page, state) {
  const chat = page.locator("#chat figure");
  const runtime = page.locator("#runtime figure");
  if (state === "empty") {
    assert.doesNotMatch(await chat.innerText(), /What changed/u);
    return;
  }
  assert.match(await chat.innerText(), /What changed/u);
  assert.match(await runtime.innerText(), /Read-only command/u);
  assert.equal(await runtime.locator("code").innerText(), "npm test -- duration");
  assert.doesNotMatch(await runtime.innerText(), /\$ npm/u);
  if (state === "loading") {
    assert.match(await page.locator("#workbench figure").innerText(), /Read the current guide/u);
    assert.doesNotMatch(await runtime.innerText(), /PASS|FAIL/u);
  }
  if (state === "failed") {
    assert.match(await chat.innerText(), /Partial answer/u);
    assert.match(await runtime.innerText(), /FAIL +duration/u);
    assert.doesNotMatch(await runtime.innerText(), /2 passed/u);
    const link = runtime.getByRole("link");
    await link.focus();
    assert.ok(await link.evaluate((el) => el.matches(":focus")));
  }
  if (state === "unavailable") {
    assert.match(await page.locator("#editor figure").innerText(), /const result/u);
  }
  if (state === "ready") {
    assert.match(await runtime.innerText(), /2 passed/u);
    assert.doesNotMatch(await chat.innerText(), /Partial answer/u);
  }
}

/** @param {import("@playwright/test").Page} page
 * @param {string} name */
async function primaryHover(page, name) {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  if (!(await page.evaluate(() => Boolean(window.KeikoA11y))))
    await page.addScriptTag({ path: here + "/a11y-measure.js" });
  const button = page.locator(name).first();
  if (name === ".c-composer-send") await page.locator("#chat").fill("Test hover");
  const atomic = () =>
    button.evaluate((el) => {
      const style = getComputedStyle(el);
      return (
        style.transitionDuration === "0s" ||
        !/(?:all|background|(?:^|, )color)/u.test(style.transitionProperty)
      );
    });
  assert.ok(await atomic(), name + " leaves hover without mixing the two colour pairs");
  await button.hover();
  assert.ok(await atomic(), name + " enters hover without mixing the two colour pairs");
  for (const high of [false, true]) {
    const pass = await button.evaluate((el, hc) => {
      const root = document.documentElement;
      if (hc) root.dataset.hc = "more";
      else delete root.dataset.hc;
      const style = getComputedStyle(el);
      return (
        el.matches(":hover:enabled") &&
        window.KeikoA11y.measure({ fg: style.color, bg: style.backgroundColor, min: 4.5 }).pass
      );
    }, high);
    assert.ok(pass, name);
  }
  await page.evaluate(() => {
    delete document.documentElement.dataset.hc;
  });
  await page.mouse.move(1, 1);
  await page.emulateMedia({ reducedMotion: "reduce" });
}

/** @param {import("@playwright/test").Page} page */
async function guideNavigation(page) {
  await page.goto(new globalThis.URL("guide.html", import.meta.url).href);
  assert.ok(await page.locator("#foundation[open]").isVisible());
  const jump = page.getByRole("navigation", { name: "Surface groups" });
  const legend = page.locator("#main > .stack:has(+ .jump) > .box");
  const box = await legend.boundingBox();
  const links = await jump.boundingBox();
  assert.ok(box && links && links.y > box.y + box.height, "Space below the guide legend");
  const pods = new globalThis.URL("guide.html#pods", import.meta.url).href;
  await page.goto(pods);
  const link = page.getByRole("link", { name: "Review choices and confirmation" });
  assert.ok(await link.isVisible(), "A fragment should open the addressed guide");
  await link.press("Enter");
  await page.waitForURL("**/patterns.html#embedding-model-change");
  await page.goBack();
  assert.equal(page.url(), pods);
  assert.ok(await link.isVisible(), "Back should restore the open guide");
  await page.goto(new globalThis.URL("guide.html#runtime", import.meta.url).href);
  await page.locator("#runtime[open]").waitFor();
  assert.deepEqual(
    await page.locator("details[open]").evaluateAll((nodes) => nodes.map((node) => node.id).sort()),
    ["foundation", "pods", "runtime"],
  );
}

/** @param {import("@playwright/test").Page} page */
async function exerciseSurfaces(page) {
  const summaries = page.locator("details[id] > summary");
  const tiles = page.locator("details[id] > .stack > figure");
  assert.equal(await summaries.count(), 24);
  assert.equal(await tiles.count(), await summaries.count());
  await summaries.evaluateAll((nodes) =>
    nodes.forEach((node) => node.parentElement?.setAttribute("open", "")),
  );
  for (const state of ["empty", "loading", "failed", "unavailable", "ready"]) {
    for (const tile of await tiles.all()) {
      await chooseReferenceOption(tile.locator("keiko-select"), state);
    }
    const results = await tiles.evaluateAll((nodes) =>
      nodes.map((node) => {
        const picker = node.querySelector("keiko-select");
        if (!(picker instanceof window.ReferenceSelect)) throw new Error("Missing state picker");
        const spoken = Array.from(node.querySelectorAll("output, [role=alert]")).filter((part) =>
          part.textContent.trim(),
        );
        return [
          picker.value,
          node.querySelector("[data-result]")?.getAttribute("aria-busy"),
          spoken.length,
          spoken[0]?.tagName,
          spoken[0]?.textContent.trim(),
        ];
      }),
    );
    for (const result of results) {
      assert.deepEqual(result.slice(0, 4), [
        state,
        String(state === "loading"),
        1,
        state === "failed" ? "DIV" : "OUTPUT",
      ]);
      assert.ok(result[4]);
    }
    assert.equal(new Set(results.map((result) => result[4])).size, results.length);
    assert.equal(
      await tiles.locator("[data-result]:visible").count(),
      state === "empty" ? 0 : results.length,
    );
    await recoveryContent(page, state);
  }
  const first = tiles.first().locator("keiko-select");
  await first.getByRole("button").press("e");
  await first.getByRole("listbox").press("Enter");
  const value = () =>
    first.evaluate((node) => node instanceof window.ReferenceSelect && node.value);
  assert.equal(await value(), "empty");
  assert.match(await tiles.first().getByRole("status").innerText(), /Choose a project/u);
  await chooseReferenceOption(first, "ready");
  assert.equal(await value(), "ready");
}

/** @param {import("@playwright/test").Page} page */
async function workbenchLevels(page) {
  for (const [state, tone] of [
    ["refusal", "info"],
    ["approval", "warning"],
    ["failure", "danger"],
  ]) {
    const row = page.locator('#tools [data-outcome="' + state + '"]');
    const matches = await row.evaluate((el, level) => {
      const style = getComputedStyle(el);
      return (
        style.getPropertyValue("--sev").trim() ===
          style.getPropertyValue("--feedback-" + level).trim() &&
        style.getPropertyValue("--sev").trim() !== ""
      );
    }, tone);
    assert.ok(matches, state);
  }
}
/** @param {import("@playwright/test").Page} page */
async function translatedStatus(page) {
  const status = page.locator("#mock-wb-error .st");
  const heading = page.locator('#placement [data-copy="place.title"]');
  assert.equal((await status.textContent())?.trim(), "Failed");
  for (const [section, language, failure, update] of [
    ["in-product", "de", "Fehlgeschlagen", "Update verfügbar"],
    ["placement", "en", "Failed", "Update available"],
    ["placement", "de", "Fehlgeschlagen", "Update verfügbar"],
    ["in-product", "en", "Failed", "Update available"],
  ]) {
    await page.locator(`#${section} [data-lang-set="${language}"]`).click();
    assert.equal((await status.textContent())?.trim(), failure);
    assert.equal((await heading.textContent())?.trim(), update);
    assert.deepEqual(
      await page
        .locator('[data-lang-set][aria-pressed="true"]')
        .evaluateAll((buttons) =>
          buttons.map((button) =>
            button instanceof window.HTMLElement ? button.dataset.langSet : undefined,
          ),
        ),
      [language, language],
    );
  }
}
/** @param {import("@playwright/test").Page} page */
async function avatarFocus(page) {
  await page.setViewportSize({ width: 320, height: 285 });
  const play = page.locator("#play-avatar");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await play.waitFor();
  await play.press("Enter");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await play.waitFor({ state: "hidden" });
  assert.match((await page.locator("#portrait").getAttribute("src")) ?? "", /portrait[.]jpeg$/u);
  assert.equal(await page.evaluate(() => document.activeElement?.id), "motion-status");
  await page.keyboard.press("Tab");
  assert.equal(await page.locator(":focus").getAttribute("href"), "#library");

  await page.emulateMedia({ reducedMotion: "no-preference" });
  await play.waitFor();
  const other = page.locator("[data-art]").first();
  await other.focus();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await play.waitFor({ state: "hidden" });
  assert.ok(await other.evaluate((el) => el.matches(":focus")));
}

/** @param {import("@playwright/test").Page} page */
async function shortAvatarPreview(page) {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const play = page.locator("#play-avatar");
  const portrait = page.locator("#portrait");
  await play.waitFor();
  for (const height of [256, 150]) {
    await page.setViewportSize({ width: 320, height });
    await play.focus();
    await play.evaluate((el) => window.scrollBy(0, el.getBoundingClientRect().top));
    // Let the offscreen observation settle before activation.
    const visible = await portrait.evaluate(
      (el) =>
        new Promise((resolve) => {
          const observer = new window.IntersectionObserver(([entry]) => {
            observer.disconnect();
            resolve(entry.isIntersecting);
          });
          observer.observe(el);
        }),
    );
    assert.equal(visible, false);
    assert.ok(await portrait.evaluate((el) => el.getBoundingClientRect().bottom < 0));
    await page.keyboard.press("Enter");
    await page.locator("#portrait[src$='.gif']").waitFor();
    for (const target of [portrait, play]) {
      const rect = await target.boundingBox();
      assert.ok(rect && rect.y >= 0 && rect.y + rect.height <= height, JSON.stringify(rect));
    }
    if (height === 150) await page.evaluate(() => window.scrollTo(0, 0));
    else await page.keyboard.press("Space");
    await page.locator("#portrait[src$='.jpeg']").waitFor();
  }
}

/** @param {import("@playwright/test").Page} page */
async function avatarStopVisibility(page) {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const play = page.locator("#play-avatar");
  await play.waitFor();
  for (const change of ["scroll", "resize"]) {
    await page.setViewportSize({ width: 320, height: 256 });
    await play.focus();
    await play.evaluate((el) => window.scrollBy(0, el.getBoundingClientRect().top));
    await page.keyboard.press("Enter");
    await page.locator("#portrait[src$='.gif']").waitFor();
    if (change === "scroll") await page.evaluate(() => window.scrollBy(0, -100));
    else await page.setViewportSize({ width: 320, height: 90 });
    const height = await page.evaluate(() => window.innerHeight);
    const image = await page.locator("#portrait").boundingBox();
    const button = await play.boundingBox();
    assert.ok(image && image.y < height && image.y + image.height > 0, change);
    assert.ok(button && button.y + button.height > height, change);
    if (change === "scroll") assert.ok(button.y >= height);
    await page.locator("#portrait[src$='.jpeg']").waitFor({ timeout: 1500 });
    assert.equal(await play.textContent(), "Play preview");
  }
}

test("avatar motion preference and short viewport playback", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const theme of ["dark", "light"]) {
    for (const check of [avatarFocus, shortAvatarPreview, avatarStopVisibility]) {
      await t.test(check.name + " " + theme, async (subtest) => {
        const page = await visit(browser, "avatars", theme);
        subtest.after(() => page.close());
        await check(page);
      });
    }
  }
});

test("design reference navigation preserves context on small screens", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const theme of ["dark", "light"]) {
    const page = await visit(browser, "index", theme, true);
    await page.setViewportSize({ width: 320, height: 640 });
    const menu = page.getByRole("button", { name: "Browse" });
    assert.ok(await menu.isVisible());
    await menu.press("Enter");
    const small = await page.locator(".nav :is(a, button, input):visible").evaluateAll((nodes) =>
      nodes.flatMap((node) => {
        const { width, height } = node.getBoundingClientRect();
        return width < 44 || height < 44 ? [[node.className, width, height]] : [];
      }),
    );
    assert.deepEqual(small, []);
    const spacing = await page.addStyleTag({
      content: ".nav * { letter-spacing: .12em; word-spacing: .16em; line-height: 1.5; }",
    });
    for (const width of [320, 1280]) {
      await page.setViewportSize({ width, height: 640 });
      assert.ok(
        await page
          .locator(".nav .tc-label")
          .evaluateAll((labels) => labels.every((el) => el.scrollWidth <= el.clientWidth)),
      );
    }
    await spacing.evaluate((el) => el.parentNode?.removeChild(el));
    await page.setViewportSize({ width: 320, height: 640 });
    const search = page.getByRole("searchbox", { name: "Find a page" });
    await search.fill("gutter");
    const matches = page.locator(".nav-item:visible");
    assert.equal(await matches.count(), 1);
    await search.press("Tab");
    assert.ok(await matches.evaluate((el) => el.matches(":focus")));
    await page.keyboard.press("Escape");
    assert.ok(await menu.evaluate((el) => el.matches(":focus")));
    assert.equal(await matches.count(), 0);
    await menu.press("Space");
    await search.fill("nosuchpage");
    assert.match(await page.locator(".nav [role=status]").innerText(), /No pages/u);
    await search.press("Escape");
    assert.ok((await matches.count()) >= pages.length);
    await page.setViewportSize({ width: 1280, height: 800 });
    assert.ok(await search.isVisible());
    await search.fill("composer");
    await search.press("Tab");
    await page.keyboard.press("Enter");
    await page.waitForURL("**/workspace.html");
    assert.equal(await page.locator(".nav [aria-current]").getAttribute("href"), "workspace.html");
    await page.close();
  }
});

test("Browse retains keyboard context across reflow in both directions", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const theme of ["dark", "light"]) {
    const page = await visit(browser, "index", theme, true);
    const resize = async (/** @type {number} */ width) => {
      await page.setViewportSize({ width, height: 720 });
      await page.evaluate(
        () =>
          new Promise((done) =>
            window.requestAnimationFrame(() => window.requestAnimationFrame(done)),
          ),
      );
    };
    const menu = page.getByRole("button", { name: "Browse" });
    const search = page.getByRole("searchbox", { name: "Find a page" });
    await resize(901);
    await search.fill("gutter");
    await search.press("Tab");
    await resize(900);
    assert.equal(await page.locator(":focus").getAttribute("href"), "editor-gutter.html");
    assert.equal(await menu.getAttribute("aria-expanded"), "true");
    await page.keyboard.press("Escape");
    assert.ok(await menu.evaluate((el) => el.matches(":focus")));
    await resize(901);
    assert.ok(await search.evaluate((el) => el.matches(":focus")));
    assert.equal(await search.inputValue(), "gutter");
    await resize(900);
    assert.ok(await search.evaluate((el) => el.matches(":focus")));
    const external = page.locator("main a").first();
    await external.focus();
    await resize(901);
    await resize(900);
    assert.ok(await external.evaluate((el) => el.matches(":focus")));
    await page.close();
  }
});

test("forced colours identify the current reference after focus leaves navigation", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const colorScheme of /** @type {const} */ (["light", "dark"])) {
    const page = await visit(browser, "index", colorScheme);
    await page.emulateMedia({ forcedColors: "active", colorScheme });
    for (const width of [1280, 320]) {
      await page.setViewportSize({ width, height: 800 });
      if (width === 320) await page.getByRole("button", { name: "Browse" }).press("Enter");
      await page.locator("main a").first().focus();
      const current = page.locator(".nav [aria-current=page]");
      assert.ok(await current.isVisible());
      assert.equal(
        await current.evaluate((el) => getComputedStyle(el).textDecorationLine),
        "underline",
      );
    }
    await page.close();
  }
});

test("avatar previews select a local rendition by pixel density and keep masters off the network", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const density of [1, 2]) {
    const page = await browser.newPage({ deviceScaleFactor: density, reducedMotion: "reduce" });
    /** @type {string[]} */
    const originals = [];
    page.on("request", (request) => {
      if (/avatars\/[^/]+[.](?:gif|png)$/u.test(request.url())) originals.push(request.url());
    });
    await page.goto(new globalThis.URL("avatars.html", import.meta.url).href);
    const suffix = density === 2 ? /@2x[.]webp$/u : /[a-z][.]webp$/u;
    for (const scene of await page.locator("#scenes img").all()) {
      const src = await scene.evaluate(async (el) => {
        if (!(el instanceof window.HTMLImageElement)) throw new Error("Missing scene");
        await el.decode();
        return el.currentSrc;
      });
      assert.ok(suffix.test(src), src);
    }
    for (const button of await page.locator("[data-art]").all()) {
      await button.press("Enter");
      const src = await page.locator("#art").evaluate(async (el) => {
        if (!(el instanceof window.HTMLImageElement)) throw new Error("Missing illustration");
        await el.decode();
        return el.currentSrc;
      });
      assert.ok(suffix.test(src) || src.endsWith("portrait.jpeg"), src);
      await page.keyboard.press("Escape");
    }
    assert.deepEqual(originals, []);
    await page.close();
  }
});

test("guide disclosure navigation", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const theme of ["dark", "light"]) {
    await t.test(theme, async (subtest) => {
      const page = await visit(browser, "guide", theme);
      subtest.after(() => page.close());
      await guideNavigation(page);
    });
  }
});

/** @param {import("@playwright/test").Page} page */
async function exerciseAvatars(page) {
  assert.equal(await page.locator("main a[download], a[href$='.gif']").count(), 0);
  const links = page.locator("main [data-original]");
  const files = await links.evaluateAll((nodes) =>
    nodes.map((link) => (link instanceof window.HTMLElement ? link.dataset.original : undefined)),
  );
  assert.equal(files.length, 8);
  assert.equal(new Set(files).size, 8);
  for (const file of files) assert.ok(file && existsSync(here + "/" + file));
  assert.equal(await page.locator("img[src$='.gif']").count(), 0);
  const preview = page.locator("[data-art]");
  assert.equal(await preview.count(), 7);
  for (const button of await preview.all()) {
    await button.press("Enter");
    const dialog = page.locator("#art-preview[open]");
    await dialog.waitFor();
    await page.locator("#art").evaluate(async (el) => {
      if (!(el instanceof window.HTMLImageElement)) throw new Error("Missing artwork");
      await el.decode();
    });
    await page.keyboard.press("Escape");
    assert.ok(await button.evaluate((el) => el.matches(":focus")));
  }
  // The dialog queues its close event. A newer preview can open before it arrives.
  await page.evaluate(async () => {
    const dialog = document.querySelector("#art-preview");
    const buttons = document.querySelectorAll("button[data-art]");
    if (!(dialog instanceof window.HTMLDialogElement)) throw new Error("Missing dialog");
    const [first, second] = Array.from(buttons);
    if (!(first instanceof window.HTMLButtonElement && second instanceof window.HTMLButtonElement))
      throw new Error("Missing preview controls");
    first.click();
    const closed = new Promise((done) =>
      dialog.addEventListener("close", () => done(undefined), { once: true }),
    );
    dialog.close();
    second.click();
    await closed;
  });
  assert.match((await page.locator("#art").getAttribute("src")) ?? "", /planning-compact[.]png$/u);
  await page.keyboard.press("Escape");
  const play = page.locator("#play-avatar");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await play.scrollIntoViewIfNeeded();
  await play.press("Enter");
  assert.match((await page.locator("#portrait").getAttribute("src")) ?? "", /portrait[.]gif$/u);
  await play.press("Space");
  assert.match((await page.locator("#portrait").getAttribute("src")) ?? "", /portrait[.]jpeg$/u);
  await play.press("Enter");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await play.waitFor({ state: "hidden" });
  assert.match((await page.locator("#portrait").getAttribute("src")) ?? "", /portrait[.]jpeg$/u);
}

/** @param {import("@playwright/test").Page} page
 * @param {string} name */
async function exercisePage(page, name) {
  if (name === "git-window") {
    await primaryHover(page, ".gw-commit");
    await page.locator('[data-go="empty"]').click();
    await primaryHover(page, ".gw-primary");
    await page.locator('[data-go="changes"]').click();
  }
  if (name === "coding-workbench") await workbenchLevels(page);
  if (name === "workspace") await exerciseComposer(page);
  if (name === "messages") await translatedStatus(page);
  if (name === "controls") await exerciseControls(page);
  if (name === "guide") await exerciseSurfaces(page);
  if (name === "tokens") {
    const search = page.locator("#search-tokens");
    await search.fill("busy imagery");
    assert.equal(await page.locator("#found").innerText(), "2 tokens");
    await search.clear();
    await page.getByText("Contrast checks across four modes", { exact: true }).click();
    assert.match(await page.locator("#measurement").innerText(), /^136 checks passed/u);
    await checkContrastBatch(page);
    const failed = await page.evaluate(() => window.referenceContrastFailures);
    assert.deepEqual(failed, []);
    const filter = page.locator("#availability");
    await chooseReferenceOption(filter, "reference");
    assert.ok(await page.getByText("--control-edge", { exact: true }).isVisible());
    assert.ok(await page.getByText("--space-1", { exact: true }).isHidden());
    await chooseReferenceOption(filter, "component");
    assert.ok(await page.getByText("--speed-fill", { exact: true }).isVisible());
    assert.ok(await page.getByText("--workbench-column", { exact: true }).isVisible());
    await chooseReferenceOption(filter, "product");
    assert.ok(await page.getByText("--control-edge", { exact: true }).isHidden());
    assert.ok(await page.getByText("--space-1", { exact: true }).isVisible());
    await chooseReferenceOption(filter, "all");
  }
  if (name === "inputs") {
    await exerciseSchedule(page);
    await exerciseInputExamples(page);
  }
  if (name === "components") {
    await badgeLevels(page);
    await exerciseGauges(page);
    await gaugeHover(page);
    await gaugeBounds(page);
  }
}

/** @param {import("@playwright/test").Page} page */
async function checkDialogs(page) {
  for (const [width, height] of [
    [1366, 900],
    [320, 285],
  ]) {
    await page.setViewportSize({ width, height });
    for (const opener of [page.locator("#open-review"), page.locator(".cmpModelChip").first()]) {
      await opener.click();
      const dialog = page.locator("dialog[open]");
      const rect = await dialog.boundingBox();
      assert.ok(
        rect &&
          Math.abs(2 * rect.x + rect.width - width) < 2 &&
          Math.abs(2 * rect.y + rect.height - height) < 2,
      );
      if ((await dialog.getAttribute("id")) === "review-dialog") {
        const body = dialog.getByRole("region", { name: "Git diff for format.ts" });
        assert.ok(
          await body.evaluate(
            (el) => el.matches(":focus") && getComputedStyle(el).overflowY === "auto",
          ),
        );
        assert.ok(await dialog.evaluate((el) => el.scrollHeight <= el.clientHeight));
        await page.keyboard.press("Shift+Tab");
        assert.ok(
          await dialog
            .getByRole("button", { name: "Close review" })
            .evaluate((el) => el.matches(":focus")),
        );
      }
      await page.keyboard.press("Escape");
      assert.ok(await opener.evaluate((el) => el.matches(":focus")));
    }
  }
  await page.setViewportSize({ width: 1280, height: 960 });
}

/** @param {import("@playwright/test").Page} page */
async function exerciseInputExamples(page) {
  const combo = page.locator("#combo-in");
  await combo.focus();
  await combo.press("ArrowDown");
  await combo.press("Enter");
  const model = await combo.inputValue();
  assert.ok(model);
  await combo.fill("other");
  await combo.press("Escape");
  assert.equal(await combo.inputValue(), model);
  await combo.press("ArrowDown");
  assert.equal(
    await page.locator("#combo-list [aria-selected=true]").getAttribute("data-v"),
    model,
  );
  await combo.press("Escape");
  await page.locator(".c-tag button").first().press("Enter");
  assert.equal(await page.locator(".c-tag button:focus").count(), 1);
  assert.match(await page.locator("#tag-note").innerText(), /Removed @maya/u);
  await page.keyboard.press("Enter");
  assert.equal(await page.locator("#taginput:focus").count(), 1);
  const chooser = page.waitForEvent("filechooser");
  await page.locator("#drop").press("Enter");
  await (
    await chooser
  ).setFiles({ name: "notes.txt", mimeType: "text/plain", buffer: globalThis.Buffer.alloc(0) });
  assert.match(await page.locator("#file-result").innerText(), /Selected notes.txt/u);
}

/** @param {import("@playwright/test").Locator} items */
async function checkTextBounds(items) {
  const clipped = await items.evaluateAll((elements) =>
    elements.flatMap((el) => {
      const box = el.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(el);
      const outside = Array.from(range.getClientRects()).some(
        (rect) =>
          rect.left < box.left - 1 ||
          rect.right > box.right + 1 ||
          rect.top < box.top - 1 ||
          rect.bottom > box.bottom + 1,
      );
      return outside || el.scrollWidth > el.clientWidth ? [el.textContent.trim()] : [];
    }),
  );
  assert.deepEqual(clipped, []);
}

/** @param {import("@playwright/test").Page} page */
async function gitSetup(page) {
  const actions = page.locator(".gw-cactions button");
  assert.equal(await actions.count(), 2);
  await checkTextBounds(actions);
  const neutral = await page.locator(".gw-hint").evaluate((el) => {
    const actual = getComputedStyle(el);
    const sample = document.createElement("div");
    sample.style.backgroundColor = "var(--message-surface)";
    sample.style.border = "1px solid var(--message-border)";
    el.append(sample);
    const expected = getComputedStyle(sample);
    const matches =
      actual.backgroundColor === expected.backgroundColor &&
      actual.border === expected.border &&
      actual.boxShadow === "none" &&
      el.querySelector('[data-licon="folder"]') !== null;
    sample.remove();
    return matches;
  });
  assert.ok(neutral, "Git setup uses the shared neutral hint");
}

/** @param {import("@playwright/test").Page} page */
async function gitSpokenStatus(page) {
  for (const name of [
    /seamless-diff-switcher\.tsx.*, staged, modified$/u,
    /side-by-side-diff\.tsx.*, staged, modified$/u,
    /diff-helpers\.ts.*, staged, added$/u,
    /globals\.css.*unstaged, modified$/u,
  ])
    assert.equal(await page.getByRole("button", { name }).count(), 1, String(name));
}

/** @param {import("@playwright/test").Page} page
 * @param {string} theme */
async function gitForcedSelection(page, theme) {
  if (theme !== "light" && theme !== "dark") throw new Error("Missing theme");
  await page.emulateMedia({ forcedColors: "active", colorScheme: theme });
  await page.setViewportSize({ width: 320, height: 640 });
  for (const [mode, selector, pane] of [
    ["changes", ".gw-file", ".gw-diff"],
    ["history", ".gw-commitrow", ".gw-cdetail"],
  ]) {
    await page.locator('[data-go="' + mode + '"]').click();
    const rows = page.locator(selector);
    for (const index of [0, 1, 0]) {
      await rows.nth(index).press("Enter");
      await page.locator(pane).focus();
      const marked = await rows.evaluateAll((items) =>
        items.flatMap((row, n) => {
          const style = getComputedStyle(row);
          return style.borderInlineStartStyle === "solid" &&
            Number.parseFloat(style.borderInlineStartWidth) >= 3 &&
            style.borderInlineStartColor !== style.backgroundColor
            ? [n]
            : [];
        }),
      );
      assert.deepEqual(marked, [index]);
    }
  }
  await page.emulateMedia({ forcedColors: "none", colorScheme: theme });
  await page.locator('[data-go="changes"]').click();
}

/** @param {import("@playwright/test").Page} page
 * @param {boolean} touch */
async function gitPatchNavigation(page, touch) {
  await page.setViewportSize({ width: 320, height: 640 });
  const file = page.locator(".gw-file").last();
  const patch = page.locator(".gw-diff");
  if (touch) {
    await file.tap();
    await page.locator(".gw-jump").tap();
  } else {
    await file.press("Enter");
    await file.press("ArrowRight");
  }
  assert.ok(await patch.evaluate((el) => el.matches(":focus")));
  assert.ok(
    await page.locator(".gw-comparison").evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return rect.top >= 0 && rect.bottom <= window.innerHeight;
    }),
  );
  await checkVisiblePatchLine(patch);
  if (touch) await page.locator(".gw-back").tap();
  else await page.keyboard.press("Escape");
  assert.ok(await file.evaluate((el) => el.matches(":focus")));
  await gitSpokenStatus(page);
  await gitPatchWithExplanation(page, touch);
  await page.setViewportSize({ width: 320, height: 640 });
}

/** @param {import("@playwright/test").Locator} patch */
async function checkVisiblePatchLine(patch) {
  const visible = await patch
    .locator(".gw-code")
    .first()
    .evaluate((el) => {
      const pane = el.closest(".gw-diff")?.getBoundingClientRect();
      const line = el.getBoundingClientRect();
      return (
        pane !== undefined &&
        line.top >= Math.max(0, pane.top) &&
        line.bottom <= Math.min(window.innerHeight, pane.bottom)
      );
    });
  assert.ok(visible, "The focused patch shows a readable first line");
}

/** @param {import("@playwright/test").Page} page
 * @param {boolean} touch */
async function gitPatchWithExplanation(page, touch) {
  const file = page.locator(".gw-file").first();
  const patch = page.locator(".gw-diff");
  for (const [width, height] of [
    [320, 285],
    [375, 320],
  ]) {
    await page.setViewportSize({ width, height });
    await file.press("Enter");
    await page.locator(".gw-explain").press("Enter");
    assert.ok(await page.locator(".gw-agent").isVisible());
    if (touch) await page.locator(".gw-jump").tap();
    else await file.press("ArrowRight");
    assert.ok(await patch.evaluate((el) => el.matches(":focus")));
    await checkVisiblePatchLine(patch);
    const firstPage = await patch.evaluate((el) => ({
      visible: el.getBoundingClientRect().bottom <= window.innerHeight + 1,
      height: el.clientHeight,
    }));
    assert.ok(firstPage.visible, "The whole scroll viewport fits on screen");
    if (!touch) {
      await patch.evaluate((el) => {
        if (!(el instanceof window.HTMLElement)) throw new Error("Expected a diff reading region");
        const { dataset } = el;
        delete dataset.pageRead;
        function settled() {
          if (el.scrollTop === 0) return;
          el.removeEventListener("scrollend", settled);
          dataset.pageRead = "true";
        }
        el.addEventListener("scrollend", settled);
      });
      await page.keyboard.press("PageDown");
      await page.locator(".gw-diff[data-page-read]").waitFor();
      const advance = await patch.evaluate((el) => el.scrollTop);
      assert.ok(advance > 0 && advance <= firstPage.height);
    }
    if (touch) await page.locator(".gw-back").tap();
    else await page.keyboard.press("Escape");
    assert.ok(await file.evaluate((el) => el.matches(":focus")));
  }
}

/** @param {import("@playwright/test").Page} page
 * @param {boolean} touch */
async function gitRoundTrip(page, touch) {
  const close = page.locator(".gw-close");
  const explain = page.locator(".gw-explain");
  const card = page.locator(".gw-agent");
  const patch = page.getByRole("region", { name: "Selected file changes" });
  const regenerator = page.locator(".gw-regen");
  const lines = await regenerator.evaluate((button) => {
    const range = document.createRange();
    range.selectNodeContents(button.lastChild ?? button);
    return range.getClientRects().length;
  });
  assert.equal(lines, 1, "Regenerate stays on one line");
  assert.ok(await card.isVisible());
  if (touch) await close.tap();
  else await close.press("Enter");
  assert.ok(await card.isHidden());
  assert.ok(await explain.evaluate((el) => el.matches(":focus")));
  assert.equal(await explain.getAttribute("aria-expanded"), "false");
  await patch.press("End");
  await page.waitForFunction(() => {
    const el = document.querySelector(".gw-diff");
    return el && el.scrollTop > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
  });
  if (touch) await page.locator('[data-go="history"]').tap();
  else await page.locator('[data-tab="history"]').press("Enter");
  assert.ok(await patch.isHidden());
  const details = page.getByRole("region", { name: "Commit details" });
  assert.ok(await details.isVisible());
  assert.match(await details.innerText(), /a3f9c21/u);
  if (touch) await page.locator('[data-go="changes"]').tap();
  else await page.locator('[data-tab="changes"]').press("Enter");
  assert.equal(await patch.evaluate((el) => el.scrollTop), 0);
  assert.match(await page.locator(".gw-path").innerText(), /seamless-diff-switcher.tsx/u);
  assert.match(await page.locator(".gw-scope").innerText(), /Staged.*a3f9c21/u);
  assert.ok(await card.isHidden());
  if (touch) await explain.tap();
  else await explain.press("Space");
  assert.ok(await card.isVisible());
  assert.equal(await explain.getAttribute("aria-expanded"), "true");
}

/** @param {import("@playwright/test").Page} page */
async function checkCommitDetails(page) {
  assert.equal(await page.locator(".gw-diff:visible, .gw-agent:visible").count(), 0);
  const details = page.getByRole("region", { name: "Commit details" });
  assert.ok(await details.isVisible());
  const rows = page.locator(".gw-commitrow");
  assert.equal(await rows.count(), 5);
  await rows.first().focus();
  for (const [index, row] of (await rows.all()).entries()) {
    if (index > 0) await page.keyboard.press("ArrowDown");
    assert.ok(await row.evaluate((el) => el.matches(":focus")));
    await page.keyboard.press("Enter");
    assert.equal(await row.getAttribute("aria-current"), "true");
    assert.equal(await rows.and(page.locator("[aria-current=true]")).count(), 1);
    const short = await row.locator(".hash").innerText();
    const sha = await details.locator(".gw-sha").innerText();
    assert.match(sha, /^[0-9a-f]{40}$/u);
    assert.ok(sha.startsWith(short));
    assert.equal(await details.locator(".gw-hashchip").innerText(), short);
    assert.equal(
      await details.locator(".ttl").innerText(),
      await row.locator(".gw-cmsg").innerText(),
    );
    assert.match(await details.innerText(), /Changed files/u);
    assert.equal(
      await details.locator(".gw-refs").innerText(),
      index === 0 ? "HEAD → main" : "None",
    );
    await checkTextBounds(details.locator("dd, .ttl"));
  }
  await page.keyboard.press("Home");
  await page.keyboard.press("Enter");
  await details.focus();
  assert.ok(
    await details.evaluate((el) => el.matches(":focus") && el.scrollWidth <= el.clientWidth),
  );
}

/** @param {import("@playwright/test").Locator} diff
 * @param {import("@playwright/test").Locator} citation */
async function checkPatchLines(diff, citation) {
  const rows = await diff.locator(".gw-drow").evaluateAll((items) =>
    items.map((row) => ({
      header: row.querySelector(".gw-hunk")?.textContent.trim(),
      old: row.querySelector(".gw-gut")?.textContent.trim() ?? "",
      new: row.querySelector(".gw-gut.new")?.textContent.trim() ?? "",
      added: row.classList.contains("add"),
      removed: row.classList.contains("del"),
    })),
  );
  /** @type {string[]} */
  const addedLines = [];
  let old = 0;
  let next = 0;
  let end = [0, 0];
  for (const row of rows) {
    if (row.header) {
      assert.deepEqual([old, next], end, "Previous hunk has the advertised line counts");
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(row.header);
      assert.ok(match, row.header);
      old = Number(match[1]);
      next = Number(match[3]);
      end = [old + Number(match[2] ?? 1), next + Number(match[4] ?? 1)];
      continue;
    }
    assert.equal(row.old, row.added ? "" : String(old++));
    assert.equal(row.new, row.removed ? "" : String(next++));
    if (row.added) addedLines.push("L" + row.new);
  }
  assert.deepEqual([old, next], end, "Final hunk has the advertised line counts");
  const citedLine = (await citation.innerText()).split(" · ").at(-1) ?? "";
  assert.ok(addedLines.includes(citedLine), "The explanation cites a rendered added line");
}

/** @param {import("@playwright/test").Page} page */
async function checkChangeSelection(page) {
  const files = page.locator(".gw-file");
  const diff = page.getByRole("region", { name: "Selected file changes" });
  const first = await diff.innerText();
  assert.match(first, /diff-helpers/u);
  const citation = page.locator(".gw-location");
  if (!(await citation.isVisible())) await page.locator(".gw-explain").press("Enter");
  await checkPatchLines(diff, citation);
  for (const file of (await files.all()).slice(1)) {
    await file.press("Enter");
    const path = await file.locator(".gw-fname").innerText();
    assert.equal(await file.getAttribute("aria-current"), "true");
    assert.ok((await page.locator(".gw-path").innerText()).includes(path));
    assert.notEqual(await diff.innerText(), first);
    if (path === "side-by-side-diff.tsx")
      assert.match(await diff.innerText(), /import .*textDiffEquals.*diff-helpers/u);
    await checkTextBounds(diff.locator(".gw-code"));
    assert.equal(await page.locator(".gw-agent:visible").count(), 0);
    await page.locator(".gw-explain").press("Enter");
    assert.ok((await citation.innerText()).includes(path));
    await checkPatchLines(diff, citation);
  }
  assert.match(
    await page.locator(".gw-scope").innerText(),
    /Unstaged.*index.*working tree.*a3f9c21/u,
  );
  await page.locator('[data-tab="history"]').click();
  assert.ok(await diff.isHidden());
  await page.locator('[data-tab="changes"]').click();
  assert.match(await page.locator(".gw-path").innerText(), /globals.css/u);
  await files.first().press("Space");
  assert.equal(await diff.innerText(), first);
  assert.match(await page.locator(".gw-scope").innerText(), /Staged.*a3f9c21/u);
}

/** @param {import("@playwright/test").Page} page */
async function checkDiffBounds(page) {
  const diff = page.getByRole("region", { name: "Selected file changes" });
  assert.ok(
    await diff.evaluate(
      (el) => el.clientWidth >= 200 && el.clientHeight > 0 && el.scrollWidth <= el.clientWidth,
    ),
  );
  const code = diff.locator(".gw-code");
  assert.equal(await code.count(), 14);
  assert.ok((await code.allTextContents()).every((line) => !line.includes("\n")));
  assert.match(await diff.innerText(), /diff-helpers/u);
  await checkTextBounds(code);
  for (const item of [
    page.locator(".gw-cell.last"),
    page.locator(".gw-actions button").first(),
    diff,
  ]) {
    await item.focus();
    assert.ok(
      await item.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const frame = el.closest("#gwWin")?.getBoundingClientRect();
        return (
          el.matches(":focus") && frame && rect.left >= frame.left && rect.right <= frame.right
        );
      }),
    );
  }
}

/** @param {import("@playwright/test").Page} page */
async function gitLayout(page) {
  for (const width of [320, 340, 480, 768, 901, 1024, 1280]) {
    await page.setViewportSize({ width, height: 700 });
    for (const mode of ["changes", "history", "empty"]) {
      if (mode === "history") await page.locator('[data-tab="history"]').press("Enter");
      else await page.locator('[data-go="' + mode + '"]').click();
      assert.equal(
        await page.locator("[data-go][aria-pressed=true]").getAttribute("data-go"),
        mode,
      );
      assert.ok(await page.locator("#gwWin").evaluate((el) => el.scrollWidth <= el.clientWidth));
      if (width === 320 && mode !== "changes") await checkContrastAndSemantics(page);
      if (mode === "history") await checkTextBounds(page.locator(".gw-cmsg, .gw-cmeta"));
      if (mode === "empty") {
        await gitSetup(page);
        continue;
      }
      assert.equal(
        await page.locator("[data-tab][aria-pressed=true]").getAttribute("data-tab"),
        mode,
      );
      if (mode === "history") {
        await checkCommitDetails(page);
        continue;
      }
      if (width === 320) {
        await gitRoundTrip(page, false);
        await checkChangeSelection(page);
        await gitPatchNavigation(page, false);
      }
      await checkDiffBounds(page);
    }
  }
}

/** @param {import("@playwright/test").Page} page
 * @param {string} name */
async function compactLayout(page, name) {
  if (name === "settings-models") await modelsLayout(page);
  if (name === "workspace") await narrowComposer(page);
  if (name === "git-window") await gitLayout(page);
  if (name === "Keiko Icon System") {
    for (const width of [901, 1024]) {
      await page.setViewportSize({ width, height: 720 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    }
  }
  if (name === "messages") {
    assert.ok(
      await page
        .locator(".map-table tbody td:nth-child(2)")
        .evaluateAll((cells) => cells.every((el) => el.clientWidth >= 100)),
    );
  }
  if (name === "ai-components") {
    const controls = await page
      .locator(".ai-permit-act button")
      .evaluateAll((nodes) =>
        nodes.map((el) => [el.className, getComputedStyle(el).backgroundColor]),
      );
    assert.equal(controls.length, 2);
    assert.deepEqual(controls[0], controls[1]);
  }
}

/** @param {import("@playwright/test").Page} page */
async function gitTouchTargets(page) {
  assert.ok(await page.evaluate(() => window.matchMedia("(pointer: coarse)").matches));
  for (const width of [320, 340, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    for (const mode of ["changes", "history", "empty"]) {
      await page.locator('[data-go="' + mode + '"]').tap();
      assert.equal(await page.locator("#gwWin").getAttribute("data-state"), mode);
      if (mode === "changes" && width === 320) {
        await gitRoundTrip(page, true);
        await gitPatchNavigation(page, true);
      }
      const expected = mode === "empty" ? 2 : Number(mode === "changes");
      assert.equal(await page.locator(".gw-frame .c-btn:visible").count(), expected);
      const small = await page.locator("#showcase button:visible").evaluateAll((buttons) =>
        buttons.flatMap((button) => {
          const { width: w, height: h } = button.getBoundingClientRect();
          return w < 44 || h < 44 ? [[button.className, w, h]] : [];
        }),
      );
      assert.deepEqual(small, []);
      assert.ok(await page.locator("#gwWin").evaluate((el) => el.scrollWidth <= el.clientWidth));
    }
  }
}

test("reference interactions, keyboard, contrast and reflow", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const theme of ["dark", "light"]) {
    await t.test("Git touch targets " + theme, async () => {
      const page = await visit(browser, "git-window", theme, true);
      try {
        await gitTouchTargets(page);
      } finally {
        await page.close();
      }
    });
  }
  for (const name of pages) {
    for (const theme of ["dark", "light"]) {
      await t.test(name + " " + theme, async () => {
        const page = await visit(browser, name, theme);
        try {
          if (name === "git-window") await gitSpokenStatus(page);
          if (name === "avatars") await exerciseAvatars(page);
          await exercisePage(page, name);
          await accessibility(page);
          await compactLayout(page, name);
          if (name === "git-window") await gitForcedSelection(page, theme);
        } finally {
          await page.close();
        }
      });
    }
  }
});

/** @param {import("@playwright/test").Page} page */
async function readingDefects(page) {
  return page.evaluate(() => {
    /** @type {string[]} */
    const defects = [];
    if (document.documentElement.scrollWidth > window.innerWidth) defects.push("page scroll");
    document.querySelectorAll(".ev-code, .ed-code").forEach((box) => {
      if (!box.getClientRects().length) return;
      const numbers = box.querySelectorAll(":scope > :is(.ev-gutter,.ed-gutter) > *");
      const source = box.querySelectorAll(":scope > :is(.ev-lines,.ed-lines) > *");
      if (!source.length || numbers.length !== source.length) defects.push("line count");
      for (const [i, line] of source.entries()) {
        const rect = line.getBoundingClientRect();
        const gutter = numbers[i]?.getBoundingClientRect();
        if (!gutter || Math.abs(rect.top - gutter.top) > 1 || rect.width < 1)
          defects.push("misaligned line " + (i + 1));
      }
    });
    const path = document.querySelector("#breadcrumbs .ev-crumbs");
    const menu = document.querySelector("#breadcrumbs .ev-menu");
    if (path && menu && path.getBoundingClientRect().bottom > menu.getBoundingClientRect().top)
      defects.push("path obscured");
    const selector =
      ".ev-code, .ed-code, .ev-frame, .ed-demo, .canvas-demo, .vw-win, .ac-table, .ev-console, .gx, .difg";
    for (const el of document.querySelectorAll(selector)) {
      const style = getComputedStyle(el);
      if (el.scrollWidth > el.clientWidth + 2 && style.overflowX !== "auto")
        defects.push(el.className + " clipped horizontally");
      if (el.scrollHeight > el.clientHeight + 2 && style.overflowY === "hidden")
        defects.push(el.className + " clipped vertically");
    }
    return [...new Set(defects)];
  });
}

test("editor lines, workspace diagrams and contrast tables survive text spacing and reflow", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const specimens = pages.filter(
    (name) => name.startsWith("editor-") || ["patterns", "accessibility"].includes(name),
  );
  for (const name of specimens) {
    await t.test(name, async (subtest) => {
      const page = await visit(browser, name, "light");
      subtest.after(() => page.close());
      const problems = [];
      for (const spacing of ["normal", "expanded"]) {
        if (spacing === "expanded") {
          await page.addStyleTag({
            content: `* {line-height:1.5!important;letter-spacing:0.12em!important;word-spacing:0.16em!important}
                      p {margin-block-end:2em!important}`,
          });
        }
        for (const width of [320, 660, 910, 1270]) {
          await page.setViewportSize({ width, height: 800 });
          const defects = await readingDefects(page);
          if (defects.length) problems.push({ spacing, width, defects });
        }
      }
      assert.deepEqual(problems, []);
    });
  }
});

test("avatar downloads and previews only use the published artwork catalogue", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ reducedMotion: "no-preference" });
  const base = "https://reference.test/";
  await page.route("**/*", (route) => {
    const url = route.request().url();
    if (url === base)
      return route.fulfill({
        contentType: "text/html",
        body: read("avatars.html")
          .replace(
            'data-original="assets/avatars/planning.png"',
            'data-original="assets/avatars/draft.png"',
          )
          .replace(
            'data-original="assets/avatars/portrait.gif"',
            'data-original="assets/avatars/revision.gif"',
          ),
      });
    if (url === base + "avatars.js") return route.fulfill({ path: here + "/avatars.js" });
    return route.abort();
  });
  await page.goto(base);
  const links = page.locator("a[download]");
  const expected = await page
    .locator("code[data-original]")
    .evaluateAll((files) =>
      files
        .slice(1, -1)
        .map((file) => (file instanceof window.HTMLElement ? file.dataset.original : undefined)),
    );
  assert.equal(expected.length, 6);
  assert.deepEqual(
    await links.evaluateAll((items) => items.map((item) => item.getAttribute("href"))),
    expected,
  );
  assert.ok(await page.locator("[data-art]").first().isHidden());
  assert.ok(await page.locator("#play-avatar").isHidden());
});

test("the gutter key and change markers remain visible in their cells", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await visit(browser, "editor-gutter", "light");
  for (const width of [320, 910, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    const tags = page.locator(".gwell .ev-callout, .gwell .gv > *");
    assert.equal(await tags.count(), 10);
    const problems = await tags.evaluateAll((items) =>
      items.flatMap((item) => {
        const area = item.closest(".gwell")?.getBoundingClientRect();
        const rect = item.getBoundingClientRect();
        if (
          !area ||
          rect.top < area.top ||
          rect.bottom > area.bottom ||
          rect.left < area.left ||
          rect.right > area.right ||
          !rect.width ||
          !rect.height
        )
          return [item.className];
        return [];
      }),
    );
    assert.deepEqual(problems, []);
  }
});

test("Markdown keeps keyboard focus separate from the selected view", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await visit(browser, "editor-markdown", "dark", true);
  await page.setViewportSize({ width: 320, height: 800 });
  const switcher = page.getByRole("group", { name: "Markdown view" });
  assert.ok(await switcher.evaluate((node) => node instanceof window.HTMLFieldSetElement));
  const code = switcher.getByRole("button", { name: "Code" });
  for (const forcedColors of /** @type {const} */ (["none", "active"])) {
    await page.emulateMedia({ forcedColors });
    await code.focus();
    for (const name of ["Code", "Split", "Preview"]) {
      const button = switcher.getByRole("button", { name });
      assert.ok(await button.evaluate((el) => el.matches(":focus")));
      await page.keyboard.press("Enter");
      assert.equal(await button.getAttribute("aria-pressed"), "true");
      const focus = await button.evaluate((el) => {
        if (!(el instanceof window.HTMLButtonElement)) throw new Error("Missing toggle");
        const s = getComputedStyle(el);
        return [
          s.outlineStyle,
          parseFloat(s.outlineOffset),
          parseFloat(s.outlineWidth),
          el.offsetHeight,
          el.offsetWidth,
        ];
      });
      assert.equal(focus[0], "solid");
      assert.ok(Number(focus[1]) >= 0 && Number(focus[2]) >= 2);
      assert.ok(Number(focus[3]) >= 44 && Number(focus[4]) >= 44);
      assert.equal(await page.locator("#mdDemo .mdcode").isVisible(), name !== "Preview");
      assert.equal(await page.locator("#mdDemo .mdrender").isVisible(), name !== "Code");
      await page.keyboard.press("Tab");
    }
  }
});

test("the library links to real destinations, including in-page anchors", () => {
  for (const name of pages) {
    const file = name + ".html";
    for (const [, href] of read(file).matchAll(/\bhref="([^"]*)"/gu)) {
      assert.ok(href && href !== "#", file);
      const target = new globalThis.URL(href, new globalThis.URL(file, import.meta.url));
      if (target.protocol !== "file:") continue;
      const hash = target.hash.slice(1);
      target.hash = "";
      assert.ok(existsSync(target), file + " → " + href);
      if (hash && target.pathname.endsWith(".html")) {
        assert.ok(
          readFileSync(target, "utf8").includes('id="' + decodeURIComponent(hash) + '"'),
          file + " → " + href,
        );
      }
    }
  }
});

test("the browser guide uses the launcher and waits for confirmation in this profile", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await visit(browser, "flows", "light", true);
  const flow = page.locator("#auth");
  const action = (/** @type {string} */ name) => flow.getByRole("button", { name, exact: true });
  const labels = await flow.getByRole("button").allTextContents();
  assert.deepEqual(
    labels.map((label) => label.trim()),
    ["Connect browser"],
  );
  for (const file of ["flows.html", "guide.html", "PATTERNS.md"]) {
    assert.doesNotMatch(read(file), /request approval|comparison code|invitation expired/iu);
  }
  await action("Connect browser").tap();
  for (const example of ["Show failed launch", "Show other window"]) {
    assert.ok(await action("Connecting…").isDisabled());
    await action(example).press("Enter");
    assert.equal(await flow.getByText("Browser connected", { exact: true }).isVisible(), false);
    await action("Retry").press("Space");
  }
  await action("Show confirmed connection").press("Enter");
  assert.ok(await flow.getByText("Browser connected", { exact: true }).isVisible());
  await action("Show restart").press("Enter");
  assert.match(await flow.innerText(), /draft/u);
  await action("Connect browser").press("Enter");
  assert.ok(await action("Connecting…").isDisabled());
});

/** @param {string[]} stages */
function recoveryPath(stages) {
  // Each launcher retry returns to the pending state before it can have an outcome.
  return stages.includes("opening")
    ? [
        "unconnected",
        "opening",
        "launch-failed",
        "opening",
        "elsewhere",
        "opening",
        "connected",
        "restarted",
        "opening",
        "connected",
      ]
    : stages;
}

test("setup examples lead from each interruption through recovery", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const theme of ["light", "dark"]) {
    const page = await visit(browser, "flows", theme, true);
    await page.setViewportSize({ width: 320, height: 740 });
    await page.addScriptTag({
      path: createRequire(import.meta.url).resolve("axe-core/axe.min.js"),
    });
    const journeys = page.locator("[data-journey]");
    assert.equal(await journeys.count(), 3);
    assert.equal(await journeys.locator("input,textarea,[contenteditable]").count(), 0);
    for (const flow of await journeys.all()) {
      const first = flow.locator("[data-stage]").first();
      const stages = await flow
        .locator("[data-stage]")
        .evaluateAll((nodes) => nodes.map((node) => node.id));
      assert.ok(stages.length >= 4);
      for (const button of await flow.getByRole("button", { includeHidden: true }).all()) {
        if (await button.isDisabled()) {
          assert.equal((await button.innerText()).trim(), "Connecting…");
          continue;
        }
        const id = await button.getAttribute("aria-controls");
        assert.ok(id);
        assert.equal(await flow.locator('[data-stage][id="' + id + '"]').count(), 1);
      }
      const path = recoveryPath(stages);
      assert.deepEqual(new Set(path), new Set(stages));
      for (const name of path) {
        const scene = flow.locator('[data-stage][id="' + name + '"]');
        const trigger = flow.locator('[aria-controls="' + name + '"]:visible');
        if (!(await scene.isVisible())) {
          await trigger.first().press("Enter");
          assert.ok(await scene.locator("h3").evaluate((el) => el.matches(":focus")));
        }
        assert.equal(await flow.locator("[data-stage]:visible").count(), 1);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
        await checkContrastAndSemantics(page);
      }
      await flow.getByRole("button", { name: "Start again" }).press("Space");
      assert.ok(await first.isVisible());
      assert.ok(await first.locator("h3").evaluate((el) => el.matches(":focus")));
    }
    await page.close();
  }
});

test("navigation changes the associated content without losing keyboard focus", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const theme of ["light", "dark"]) {
    const page = await visit(browser, "nav-components", theme, true);
    await page.setViewportSize({ width: 320, height: 680 });
    const tabs = page.locator("#utabs [role=tab]");
    await tabs.first().press("ArrowLeft");
    for (const key of ["Home", "End", "ArrowRight", "ArrowLeft"]) {
      await page.keyboard.press(key);
      const current = page.locator('#utabs [aria-selected="true"]');
      const panel = page.getByRole("tabpanel");
      assert.ok(await current.evaluate((el) => el.matches(":focus")));
      assert.equal(await panel.count(), 1);
      assert.equal(await panel.getAttribute("id"), await current.getAttribute("aria-controls"));
      assert.equal(await panel.getAttribute("aria-labelledby"), await current.getAttribute("id"));
    }
    const pager = page.locator("#pager");
    const previous = pager.getByRole("button", { name: "Previous" });
    const next = pager.getByRole("button", { name: "Next" });
    assert.ok(await previous.isDisabled());
    await next.press("Enter");
    assert.equal(await pager.locator("[aria-current=page]").innerText(), "2");
    assert.match(await page.locator("#page-result").innerText(), /Page 2 of 3/u);
    await next.press("Space");
    assert.ok(await next.isDisabled());
    assert.ok(await pager.locator("[aria-current=page]").evaluate((el) => el.matches(":focus")));
    await previous.click();
    assert.equal(await pager.locator("[aria-current=page]").innerText(), "2");
    const trigger = page.locator('[aria-controls="ctxmenu"]');
    const menu = page.locator("#ctxmenu");
    const activeItem = menu.locator('[role="menuitem"][tabindex="0"]');
    await trigger.press("ArrowUp");
    assert.equal(await activeItem.count(), 1);
    assert.ok(await activeItem.evaluate((item) => item.matches(":focus")));
    assert.ok(
      await menu
        .getByRole("menuitem")
        .last()
        .evaluate((el) => el.matches(":focus")),
    );
    await page.keyboard.press("Home");
    assert.equal(await activeItem.count(), 1);
    assert.ok(await activeItem.evaluate((item) => item.matches(":focus")));
    await menu.getByRole("menuitem").last().hover();
    assert.ok(
      await menu
        .getByRole("menuitem")
        .first()
        .evaluate((el) => el.matches(":focus")),
    );
    await page.keyboard.press("Escape");
    assert.ok(await menu.isHidden());
    assert.ok(await trigger.evaluate((el) => el.matches(":focus")));
    await trigger.press("Enter");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    assert.ok(await menu.isHidden());
    assert.ok(await trigger.evaluate((el) => el.matches(":focus")));
    assert.match(await page.locator("#action-result").innerText(), /plan.md/u);
    await trigger.click();
    await trigger.click();
    assert.ok(await menu.isHidden(), "clicking the same trigger dismisses the menu");
    await trigger.press("ArrowDown");
    await page.keyboard.press("Shift+Tab");
    assert.ok(await menu.isHidden());
    assert.ok(await trigger.evaluate((el) => el.matches(":focus")));
    await trigger.click();
    await page.keyboard.press("Tab");
    assert.ok(await menu.isHidden());
    assert.ok(await page.evaluate(() => document.activeElement?.tagName !== "BODY"));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
    for (const action of /** @type {const} */ (["click", "tap"])) {
      await page.goto(new globalThis.URL("nav-components.html#ctx", import.meta.url).href);
      await trigger.press("Enter");
      await page.locator("#ctx a")[action]();
      await page.waitForURL("**/guide.html#editor");
      assert.ok(await page.locator("details#editor").evaluate((el) => el.hasAttribute("open")));
    }
    await page.close();
  }
});
