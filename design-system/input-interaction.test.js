import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { assertTrackPaint } from "./paint-test-support.js";
import { chromiumTest as test } from "./test-engines.js";

test("input examples use one focus ring and commit after pointer release", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ reducedMotion: "reduce" });
  page.setDefaultTimeout(2500);
  await page.goto(new globalThis.URL("inputs.html", import.meta.url).href);
  await t.test("combobox is focused through its frame", async () => {
    const input = page.locator("#combo-in");
    await input.press("ArrowDown");
    const rings = await input.evaluate((node) => {
      const field = getComputedStyle(node);
      const shell = getComputedStyle(node.closest(".c-combo-input") ?? node);
      return [field.outlineStyle, field.boxShadow, shell.outlineStyle];
    });
    assert.deepEqual(rings, ["none", "none", "solid"]);
  });
  await t.test("dragging away cancels the proposed choice", async () => {
    const input = page.locator("#combo-in");
    await input.fill("20b");
    const choice = page.getByRole("option", { name: "gpt-oss-20b" });
    await choice.scrollIntoViewIfNeeded();
    const box = await choice.boundingBox();
    assert.ok(box);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(4, 4);
    await page.mouse.up();
    assert.equal(await input.inputValue(), "20b");
    await choice.click();
    assert.equal(await input.inputValue(), "gpt-oss-20b");
  });
  await t.test("slider fills its track without shrinking the pointer target", async () => {
    const slider = page.getByRole("slider", { name: "Temperature" });
    assert.match(await slider.ariaSnapshot(), /0\.35/u);
    await assertTrackPaint(slider, ["--slider-fill", "--slider-track"]);
    await slider.press("ArrowRight");
    assert.equal(await page.locator("#sv1").innerText(), "0.36");
    await slider.press("End");
    assert.equal(await page.locator("#sv1").innerText(), "1.00");
    assert.equal(await slider.getAttribute("aria-valuetext"), "1.00");
    const painted = await slider.evaluate((node) => {
      const style = getComputedStyle(node);
      return [
        style.backgroundColor,
        style.getPropertyValue("--reference-slider-fill").trim(),
        node.getBoundingClientRect().height,
      ];
    });
    assert.deepEqual(painted.slice(0, 2), ["rgba(0, 0, 0, 0)", "100%"]);
    assert.ok(Number(painted[2]) >= 24);
  });
  await t.test("stepper announces invalid input and can recover by keyboard", async () => {
    const input = page.locator("#step");
    await input.fill("33");
    assert.equal(await input.getAttribute("aria-invalid"), "true");
    assert.match(await page.locator("#step-note").innerText(), /1.+32/u);
    await input.press("ArrowDown");
    assert.equal(await input.inputValue(), "32");
    assert.equal(await input.getAttribute("aria-invalid"), "false");
  });
  await t.test("stepper focus is drawn by the active control only", async () => {
    const nudge = page.getByRole("button", { name: "Increase" });
    await page.locator("#step").focus();
    await page.keyboard.press("Tab");
    assert.ok(await nudge.evaluate((node) => node.matches(":focus-visible")));
    const rings = await nudge.evaluate((node) => [
      getComputedStyle(node).outlineStyle,
      getComputedStyle(node.closest(".c-stepper") ?? node).boxShadow,
    ]);
    assert.deepEqual(rings, ["solid", "none"]);
  });
  await t.test("calendar uses the reference dialog and synchronises native input", async () => {
    await page.setViewportSize({ width: 320, height: 844 });
    await page.getByRole("button", { name: "Show calendar" }).click();
    const dialog = page.getByRole("dialog", { name: "Choose a schedule date" });
    assert.ok(await dialog.isVisible());
    const previous = await dialog.getByRole("button", { name: "Previous month" }).boundingBox();
    const next = await dialog.getByRole("button", { name: "Next month" }).boundingBox();
    assert.ok(previous && next && previous.y === next.y && previous.x < next.x);
    const date = dialog.getByRole("button", { name: "Sunday, June 21, 2026" });
    assert.ok(await date.evaluate((node) => node.matches(":focus")));
    assert.equal(await date.evaluate((node) => getComputedStyle(node).justifyContent), "center");
    await date.press("ArrowRight");
    await page.keyboard.press("Enter");
    assert.ok(await dialog.isHidden());
    assert.equal(await page.locator("#calendar").inputValue(), "2026-06-22");
    assert.equal(await page.getByRole("spinbutton", { name: "Day" }).inputValue(), "22");
    assert.ok(
      await page
        .getByRole("button", { name: "Show calendar" })
        .evaluate((node) => node.matches(":focus")),
    );
  });
});

test("stepper paints one focus outline in forced colours", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ forcedColors: "active" });
  await page.goto(new globalThis.URL("inputs.html", import.meta.url).href);
  const input = page.getByRole("spinbutton", { name: "Parallel runs" });
  const shell = page.locator(".c-stepper");
  await input.press("Home");
  assert.equal(await input.evaluate((node) => getComputedStyle(node).outlineStyle), "none");
  assert.equal(await shell.evaluate((node) => getComputedStyle(node).outlineStyle), "solid");
  await page.keyboard.press("Tab");
  const increase = page.getByRole("button", { name: "Increase" });
  assert.ok(await increase.evaluate((node) => node.matches(":focus-visible")));
  assert.equal(await increase.evaluate((node) => getComputedStyle(node).outlineStyle), "solid");
  assert.equal(await shell.evaluate((node) => getComputedStyle(node).outlineStyle), "none");
});

test("the schedule calendar browses dates without committing them", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(2500);
  t.beforeEach(async () => {
    await page.goto(new globalThis.URL("inputs.html", import.meta.url).href);
  });
  const field = page.locator("#calendar");
  const opener = page.getByRole("button", { name: "Show calendar" });
  const calendar = page.getByRole("dialog", { name: "Choose a schedule date" });
  const day = calendar.locator("[data-calendar-day]:focus");

  await t.test("calendar month buttons browse in both directions", async () => {
    await opener.click();
    await calendar.getByRole("button", { name: "Next month" }).click();
    assert.equal(
      await calendar.getByRole("grid").getAttribute("aria-labelledby"),
      "calendar-month",
    );
    assert.equal(await calendar.locator("#calendar-month").innerText(), "July 2026");
    await calendar.getByRole("button", { name: "Previous month" }).click();
    assert.equal(await calendar.locator("#calendar-month").innerText(), "June 2026");
    assert.equal(await field.inputValue(), "2026-06-21");
    await page.keyboard.press("Escape");
  });

  await t.test("calendar keyboard navigation covers week, month and year movement", async () => {
    await opener.click();
    for (const [key, date] of [
      ["Home", "2026-06-15"],
      ["End", "2026-06-21"],
      ["PageUp", "2026-05-21"],
      ["PageDown", "2026-06-21"],
      ["Shift+PageDown", "2027-06-21"],
      ["Shift+PageUp", "2026-06-21"],
    ]) {
      await page.keyboard.press(key);
      assert.equal(await day.getAttribute("data-calendar-day"), date, key);
    }
    assert.equal(await field.inputValue(), "2026-06-21");
    await page.keyboard.press("Escape");
  });

  await t.test("calendar stays within both limits for buttons and keys", async () => {
    for (const { value, blocked, keys } of [
      { value: "2026-01-01", blocked: "Previous month", keys: ["PageUp", "Home"] },
      { value: "2030-12-31", blocked: "Next month", keys: ["PageDown", "End"] },
    ]) {
      await field.fill(value);
      await opener.click();
      const direction = calendar.getByRole("button", { name: blocked });
      assert.equal(await direction.getAttribute("aria-disabled"), "true");
      await direction.press("Enter");
      await calendar.locator('[data-calendar-day="' + value + '"]').focus();
      for (const key of keys) {
        await page.keyboard.press(key);
        assert.equal(await day.getAttribute("data-calendar-day"), value, key);
      }
      assert.equal(await field.inputValue(), value);
      await page.keyboard.press("Escape");
    }
  });
});
