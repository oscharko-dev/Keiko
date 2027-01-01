// Targeted engine checks. See AUDIT.md for prerequisites.
import assert from "node:assert/strict";
import { test } from "node:test";
import { engines } from "./test-engines.js";
import { chooseReferenceOption } from "./select-test-support.js";

/** @param {string} name */
const url = (name) => new globalThis.URL(name + ".html", import.meta.url).href;

/** @param {import("@playwright/test").Page} page */
async function catalogue(page) {
  await page.goto(url("tokens"));
  const result = await page.evaluate(() => {
    const pair = { fg: "var(--text-primary)", bg: "var(--surface-primary)", min: 4.5 };
    const missing = { ...pair, fg: "var(--unknown-colour)" };
    return {
      failures: window.referenceContrastFailures,
      batch: window.KeikoA11y.measureBatch([pair, missing, pair]),
      separate: window.KeikoA11y.measure(pair),
    };
  });
  const [ink, unknown, repeated] = result.batch;
  assert.equal(ink.pass, true);
  assert.deepEqual(repeated, ink);
  assert.deepEqual(result.separate, ink);
  assert.deepEqual(result.failures, []);
  assert.equal(unknown.unresolved, true);
  assert.equal(unknown.pass, false);
  assert.ok(Number.isNaN(unknown.min));
  const { dark, light, darkHC, lightHC } = ink.ratios;
  assert.ok(dark > 14 && light > 14 && dark !== light);
  assert.ok(darkHC > dark && lightHC > light && lightHC !== darkHC);
}

/** @param {import("@playwright/test").Page} page */
async function dictation(page) {
  await page.goto(url("workspace"));
  const forms = page.locator(".c-composer");
  assert.equal(await forms.count(), 2);
  for (const box of await forms.all()) {
    const draft = box.locator("textarea");
    const dictate = box.getByRole("button", { name: "Dictate" });
    const text = "Review the tests";
    const sample = "Explain the latest change.";
    await draft.pressSequentially(text);
    await draft.press("ControlOrMeta+a");
    await dictate.click();
    assert.ok(await draft.evaluate((el) => el.matches(":focus")));
    if ((await draft.inputValue()) === text) {
      assert.match(await box.getByRole("status").innerText(), /Dictation unavailable/u);
      await draft.press("ControlOrMeta+z");
      assert.equal(await draft.inputValue(), "");
      await draft.press("ControlOrMeta+Shift+z");
      assert.equal(await draft.inputValue(), text);
    } else {
      assert.equal(await draft.inputValue(), text + " " + sample);
      await draft.press("ControlOrMeta+z");
      assert.equal(await draft.inputValue(), text);
      await draft.press("ControlOrMeta+Shift+z");
      assert.equal(await draft.inputValue(), text + " " + sample);
    }
    await chooseReferenceOption(page.locator("#simulation"), "done");
    await draft.press("Enter");
    assert.equal(await draft.inputValue(), "");
    await dictate.click();
    if ((await draft.inputValue()) === "") {
      assert.ok(await box.getByRole("link", { name: /new tab/u }).isVisible());
      assert.match(await box.getByRole("status").innerText(), /Dictation unavailable/u);
    } else {
      assert.equal(await draft.inputValue(), sample);
      await draft.press("ControlOrMeta+z");
      assert.equal(await draft.inputValue(), "");
    }
  }
  await page.reload();
  for (const box of await forms.all()) {
    const draft = box.locator("textarea");
    await box.getByRole("button", { name: "Dictate" }).click();
    assert.equal(await draft.inputValue(), "Explain the latest change.");
    await draft.press("ControlOrMeta+z");
    assert.equal(await draft.inputValue(), "");
  }
}

/**
 * Sample the painted pair on every frame during a switch in both directions.
 * No frame may combine the new ink with the old fill, even for one refresh.
 * @param {import("@playwright/test").Page} page
 * @param {string} name
 * @param {string} selector
 */
async function paletteFrames(page, name, selector) {
  await page.goto(url(name));
  const control = page.locator(selector).first();
  const frames = await control.evaluate(async (element) => {
    const read = () => {
      const style = getComputedStyle(element);
      return [style.color, style.backgroundColor].join("/");
    };
    const samples = [];
    for (const value of ["dark", "light"]) {
      const option = document.querySelector('.tc-opt[data-val="' + value + '"]');
      if (!(option instanceof window.HTMLButtonElement)) throw new Error(value);
      const old = read();
      option.click();
      const colors = new Set([read()]);
      const start = window.performance.now();
      do {
        await new Promise(window.requestAnimationFrame);
        colors.add(read());
      } while (window.performance.now() - start < 200);
      samples.push({ old, colors: [...colors] });
    }
    return samples;
  });
  for (const { old, colors } of frames) {
    assert.equal(colors.length, 1, name + " " + colors.join(" → "));
    assert.notEqual(colors[0], old, name);
  }
}

for (const engine of engines) {
  test(engine.name() + " browser editing and appearance", async (t) => {
    const browser = await engine.launch();
    t.after(() => browser.close());
    for (const motion of /** @type {const} */ (["reduce", "no-preference"])) {
      await t.test("measured tokens with motion " + motion, async () => {
        const page = await browser.newPage({ reducedMotion: motion });
        await catalogue(page);
        await page.close();
      });
    }
    await t.test("normal palette stays measurable under OS high contrast", async () => {
      const page = await browser.newPage({ contrast: "more" });
      await catalogue(page);
      assert.equal(await page.locator("html").getAttribute("data-hc"), null);
      await page.close();
    });
    for (const theme of ["dark", "light"]) {
      await t.test("keyboard dictation in " + theme, async () => {
        const page = await browser.newPage();
        await page.addInitScript((v) => localStorage.setItem("keiko-ds-theme", v), theme);
        await dictation(page);
        await page.close();
      });
    }
    for (const [name, selector] of [
      ["controls", 'button[type="reset"]'],
      ["workspace", "#open-review"],
      ["inputs", "#drop"],
      ["editor-markdown", 'button[aria-label="Preview"]'],
    ]) {
      await t.test("palette switch on " + name, async () => {
        const page = await browser.newPage({ reducedMotion: "no-preference" });
        await page.addInitScript(() => localStorage.setItem("keiko-ds-theme", "light"));
        page.setDefaultTimeout(4000);
        await paletteFrames(page, name, selector);
        // A media-query change event can arrive after the first painted frame.
        // Inspect the resting style before asking the OS to change contrast.
        const mixed = await page
          .locator(selector)
          .first()
          .evaluate((element) => {
            const style = getComputedStyle(element);
            const durations = style.transitionDuration.split(",").map((s) => Number.parseFloat(s));
            return style.transitionProperty
              .split(",")
              .filter(
                (property, i) =>
                  durations[i % durations.length] > 0 &&
                  /all|color|background|fill/u.test(property),
              );
          });
        assert.deepEqual(mixed, []);
        for (const contrast of /** @type {const} */ (["more", "no-preference"])) {
          await page.emulateMedia({ contrast });
          const transitions = await page
            .locator(selector)
            .first()
            .evaluate(async (element) => {
              await new Promise(window.requestAnimationFrame);
              return element
                .getAnimations()
                .map((a) => (a instanceof window.CSSTransition ? a.transitionProperty : ""))
                .filter((property) => property.includes("color"));
            });
          assert.deepEqual(transitions, []);
        }
        await page.close();
      });
    }
  });
}

for (const engine of engines) {
  test(engine.name() + " keeps contrast examples in sync with their actual colours", async (t) => {
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ reducedMotion: "reduce", contrast: "no-preference" });
    await page.addInitScript(() => localStorage.setItem("keiko-ds-theme", "dark"));
    await page.goto(url("accessibility"));
    const normal = page.locator("#contrast .ac-ratio").first();
    const high = page.locator("#high-contrast .ac-ratio").first();
    const dark = await normal.innerText();
    await page.getByRole("radio", { name: "Light appearance" }).click();
    const light = await normal.innerText();
    assert.notEqual(dark, light);
    const highLight = await high.innerText();
    assert.ok(Number.parseFloat(highLight) > Number.parseFloat(light));
    await page.getByRole("radio", { name: "High contrast" }).click();
    assert.equal(await normal.innerText(), highLight);
    await page.getByRole("radio", { name: "Dark appearance" }).click();
    assert.equal(await normal.innerText(), await high.innerText());
    assert.notEqual(await high.innerText(), highLight);
    await page.getByRole("radio", { name: "Contrast follows the operating system" }).click();
    assert.equal(await normal.innerText(), dark);
  });
}
