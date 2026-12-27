import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";
import { chromiumTest as test } from "./test-engines.js";

const directory = import.meta.dirname;
const pages = readdirSync(directory, { recursive: true, encoding: "utf8" })
  .filter((name) => name.endsWith(".html"))
  .sort((left, right) => left.localeCompare(right, "en"));

const lockedNativeControls = {
  "coding-workbench-frame.html": {
    selector: "#wf-approval-push > details > summary",
    finding: "The push approval Details summary still shows the native marker.",
  },
  "connector-results.html": {
    selector: "#f151 .c-fold-pick > input[type=checkbox]",
    finding: "The three Jira proposal selection rows still show native checkboxes.",
  },
};

/** @param {import("@playwright/test").Page} page @param {string} exception */
async function nativeParts(page, exception) {
  return page.evaluate(async (skip) => {
    const details = [...document.querySelectorAll("details")].filter((node) => !node.open);
    const dialogs = [...document.querySelectorAll("dialog")].filter((node) => !node.open);
    const toggles = [...details, ...dialogs].map(
      (node) => new Promise((resolve) => node.addEventListener("toggle", resolve, { once: true })),
    );
    for (const disclosure of details) disclosure.open = true;
    for (const dialog of dialogs) dialog.show();
    await Promise.all(toggles);
    /** @param {HTMLInputElement} node */
    function nativeInput(node) {
      const paint = getComputedStyle(node);
      const mark = node.type === "checkbox" ? ".bx" : ".rb";
      if (["checkbox", "radio"].includes(node.type)) {
        return !node.nextElementSibling?.matches(mark) || paint.opacity !== "0";
      }
      if (node.type === "range") return paint.appearance !== "none";
      if (node.type === "file") return node.id !== "sample-file" || !node.hidden;
      if (["date", "number"].includes(node.type)) {
        return (
          !node.matches("#calendar.c-datefield, #schedule input.seg, #step") ||
          paint.appearance !== "textfield"
        );
      }
      return ["color", "time", "datetime-local", "week", "month"].includes(node.type);
    }

    /** @param {Element} node */
    function nativePart(node) {
      if (skip && node.matches(skip)) return false;
      if (node.matches("select, meter, input[list]")) return true;
      if (node.matches("summary")) return getComputedStyle(node).listStyleType !== "none";
      if (node.matches("progress")) return getComputedStyle(node).appearance !== "none";
      return node instanceof window.HTMLInputElement && nativeInput(node);
    }

    return [...document.querySelectorAll("select, input, summary, progress, meter")]
      .filter(nativePart)
      .map(
        (node) =>
          node.tagName +
          (node.id ? "#" + node.id : "") +
          (node instanceof window.HTMLInputElement ? ":" + node.type : ""),
      );
  }, exception);
}

test("rendered reference pages use Keiko control surfaces", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ reducedMotion: "reduce" });
  /** @type {string[]} */
  const failures = [];
  for (const name of pages) {
    await page.goto(pathToFileURL(resolve(directory, name)).href);
    const locked = Object.entries(lockedNativeControls).find(([file]) => file === name)?.[1];
    const parts = await nativeParts(page, locked?.selector ?? "");
    if (parts.length) failures.push(name + ": " + parts.join(", "));
  }
  assert.deepEqual(failures, []);
});

test("rendered guard identifies added browser-painted controls", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(
    '<details><summary>Open</summary><select><option>List</option></select><dialog><input type="checkbox"><input type="color"></dialog></details>',
  );
  assert.deepEqual(await nativeParts(page, ""), [
    "SUMMARY",
    "SELECT",
    "INPUT:checkbox",
    "INPUT:color",
  ]);
});

test("View uses a Keiko list and commits from the keyboard", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(2500);
  await page.goto(pathToFileURL(resolve(directory, "controls.html")).href);
  const control = page.locator("#view");
  const trigger = control.getByRole("button", { name: /^View:/u });
  await page.getByText("View", { exact: true }).click();
  assert.equal(await trigger.getAttribute("aria-expanded"), "true");
  const list = page.getByRole("listbox");
  assert.equal(await list.getByRole("option", { name: "Table", selected: true }).count(), 1);
  await list.press("End");
  assert.equal(
    await control.evaluate((node) => node instanceof window.ReferenceSelect && node.value),
    "Table",
  );
  await list.press("Escape");
  assert.ok(await list.isHidden());
  assert.equal(await trigger.evaluate((node) => node === document.activeElement), true);
  await trigger.press("l");
  await list.press("Enter");
  assert.equal(
    await control.evaluate((node) => node instanceof window.ReferenceSelect && node.value),
    "List",
  );
  assert.equal(await page.locator("#items li:visible").count(), 2);
});

test("select keeps the committed mark through hover, search, busy state and dismissal", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    reducedMotion: "reduce",
    viewport: { width: 390, height: 844 },
  });
  page.setDefaultTimeout(2500);
  await page.goto(pathToFileURL(resolve(directory, "components.html")).href);
  const control = page.locator("#select-example");
  const trigger = control.getByRole("button");
  const options = control.getByRole("listbox");
  await trigger.click();
  const chosen = options.getByRole("option", { name: "List", selected: true });
  assert.ok(await chosen.locator(".c-keiko-select-check").isVisible());
  assert.equal(
    await options.getByRole("option", { name: "Compact table" }).getAttribute("aria-disabled"),
    "true",
  );
  await options.getByRole("option", { name: "Table", exact: true }).hover();
  assert.ok(await chosen.locator(".c-keiko-select-check").isVisible());
  assert.match((await trigger.getAttribute("aria-label")) ?? "", /List/u);
  const busy = page.locator("#select-busy").getByRole("button");
  await options.press("Tab");
  assert.ok(await options.isHidden());
  assert.ok(await busy.evaluate((node) => node.matches(":focus")));
  await trigger.press("ArrowUp");
  await options.press("Home");
  await options.press("ArrowUp");
  await options.press("Enter");
  assert.match((await trigger.getAttribute("aria-label")) ?? "", /Table/u);
  await busy.press("Enter");
  assert.equal(await busy.getAttribute("aria-busy"), "true");
  assert.equal(await busy.getAttribute("aria-expanded"), "false");
  assert.ok(await page.locator("#select-disabled").getByRole("button").isDisabled());
  await exerciseSearchSelect(page);
});

/** @param {import("@playwright/test").Page} page */
async function exerciseSearchSelect(page) {
  const control = page.locator("#select-search");
  const trigger = control.getByRole("button");
  await trigger.evaluate((node) => node.scrollIntoView({ block: "end" }));
  await trigger.click();
  const menu = control.locator(".c-keiko-select-popup");
  const [fieldBounds, menuBounds] = await Promise.all([trigger.boundingBox(), menu.boundingBox()]);
  assert.ok(fieldBounds && menuBounds && menuBounds.y + menuBounds.height <= fieldBounds.y);
  const search = control.getByRole("combobox");
  assert.ok(await search.evaluate((node) => node.matches(":focus")));
  assert.ok(await control.getByRole("group", { name: "Local" }).isVisible());
  await search.fill("unknown");
  assert.equal(await control.getByRole("status").innerText(), "No matches");
  await search.fill("research");
  assert.ok(await control.getByRole("status").isHidden());
  await search.press("Enter");
  assert.match((await trigger.getAttribute("aria-label")) ?? "", /Research/u);
  await trigger.press("Space");
  await search.press("Tab");
  assert.ok(await menu.isHidden());
  const wallpaper = page.getByRole("switch", { name: "Liquid wallpaper" });
  assert.ok(await wallpaper.evaluate((node) => node.matches(":focus")));
}

test("keyboard commits the exact row even when two rows share a value", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(pathToFileURL(resolve(directory, "components.html")).href);
  await page.evaluate(() => {
    const source = document.createElement("template");
    source.innerHTML =
      '<keiko-select id="duplicates" aria-label="Engine">' +
      '<span data-option="shared">First engine</span>' +
      '<span data-option="shared">Second engine</span></keiko-select>';
    document.querySelector("main")?.prepend(source.content);
  });
  const control = page.locator("#duplicates");
  const trigger = control.getByRole("button");
  await trigger.press("ArrowDown");
  await control.getByRole("listbox").press("End");
  await control.getByRole("listbox").press("Enter");
  assert.match((await trigger.getAttribute("aria-label")) ?? "", /Second engine/u);
  await trigger.press("ArrowDown");
  assert.ok(
    await control.getByRole("option", { name: "Second engine", selected: true }).isVisible(),
  );
});

test("choosing a longer Guide value keeps the field and caption stable", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.goto(pathToFileURL(resolve(directory, "guide.html")).href + "#foundation");
  await page.evaluate(() => document.fonts.ready);
  const caption = page.locator("#foundation figcaption");
  const field = caption.locator("keiko-select");
  const trigger = field.getByRole("button");
  const before = [await trigger.boundingBox(), await caption.boundingBox()];
  const label = caption.locator("label");
  assert.equal(await label.getAttribute("for"), await trigger.getAttribute("id"));
  assert.ok(
    await label.evaluate(
      (node) =>
        node instanceof window.HTMLLabelElement && node.control instanceof window.HTMLButtonElement,
    ),
  );
  await label.click();
  await field.getByRole("option", { name: "Unavailable" }).click();
  assert.match((await trigger.getAttribute("aria-label")) ?? "", /Unavailable/u);
  const after = [await trigger.boundingBox(), await caption.boundingBox()];
  for (const [index, original] of before.entries()) {
    const next = after[index];
    assert.ok(original && next);
    assert.deepEqual(
      [next.x, next.width, next.height],
      [original.x, original.width, original.height],
    );
  }
});

test("rendered guard waits for a disclosure to create its controls", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent("<details><summary>Open</summary></details>");
  await page.evaluate(() => {
    const details = document.querySelector("details");
    details?.addEventListener("toggle", () => {
      if (!details.open) return;
      const knob = document.createElement("input");
      knob.type = "color";
      details.append(knob);
    });
  });
  assert.deepEqual(await nativeParts(page, ""), ["SUMMARY", "INPUT:color"]);
});

test("empty lists still own navigation keys without stealing search caret keys", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(pathToFileURL(resolve(directory, "components.html")).href);
  await page.evaluate(() => {
    const source = document.createElement("template");
    source.innerHTML =
      '<keiko-select id="no-eligible" aria-label="Simple"><span data-option="one" data-disabled>One</span></keiko-select>' +
      '<keiko-select id="no-eligible-search" aria-label="Searchable" data-search="Find an option">' +
      '<span data-option="one" data-disabled>One</span></keiko-select>';
    document.querySelector("main")?.prepend(source.content);
    document.addEventListener("keydown", (event) => {
      document.documentElement.dataset.keikoOwnedKey = String(event.defaultPrevented);
    });
  });
  const control = page.locator("#no-eligible");
  await control.getByRole("button").press("ArrowDown");
  for (const key of ["Home", "End", "ArrowUp", "ArrowDown"]) {
    await control.getByRole("listbox").press(key);
    assert.equal(await page.locator("html").getAttribute("data-keiko-owned-key"), "true");
  }
  await page.keyboard.press("Escape");
  const searchable = page.locator("#no-eligible-search");
  await searchable.getByRole("button").press("ArrowDown");
  await searchable.getByRole("combobox").press("Home");
  assert.equal(await page.locator("html").getAttribute("data-keiko-owned-key"), "false");
});
