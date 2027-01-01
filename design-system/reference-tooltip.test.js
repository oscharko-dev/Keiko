import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "@playwright/test";
import { chromiumTest, engines } from "./test-engines.js";

chromiumTest("icon help is drawn by Keiko for pointer and keyboard", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(2500);
  await page.goto(new globalThis.URL("editor-markdown.html", import.meta.url).href);
  const control = page
    .getByRole("group", { name: "Markdown view" })
    .getByRole("button", { name: "Code", exact: true });
  assert.equal(await control.getAttribute("title"), null);
  await control.hover();
  const tip = page.getByRole("tooltip");
  assert.equal(await tip.innerText(), "Code");
  await tip.hover();
  assert.ok(await tip.isVisible());
  await page.keyboard.press("Escape");
  assert.ok(await tip.isHidden());
  await page.mouse.move(0, 0);
  await control.press("Shift+Tab");
  await page.keyboard.press("Tab");
  assert.equal(await tip.innerText(), "Code");
  assert.ok(await control.evaluate((node) => node.matches(":focus-visible")));
  await page.keyboard.press("Escape");
  assert.ok(await tip.isHidden());
  assert.ok(await control.evaluate((node) => node.matches(":focus")));
});

// FU-1230-01.5: a tip on a plain span, such as a shortened heading, was reachable by pointer only.
chromiumTest("every tip can be reached with the keyboard", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  for (const name of ["coding-workbench-frame.html", "messages.html", "run-viewer.html"]) {
    await page.goto(new globalThis.URL(name, import.meta.url).href);
    const unreachable = await page.evaluate(() => {
      const focusable = "a[href], button, input, select, textarea, summary, [tabindex]";
      return [...document.querySelectorAll("[data-reference-tip]")]
        .filter((node) => !node.closest(`${focusable}, [aria-hidden="true"]`))
        .filter((node) => !node.querySelector(focusable))
        .map((node) => `${node.tagName} ${node.className}`);
    });
    assert.deepEqual(unreachable, [], name);
  }
  await page.goto(new globalThis.URL("coding-workbench-frame.html", import.meta.url).href);
  const heading = page.locator(".wf-head .ttl").first();
  await page.keyboard.press("Tab");
  await heading.focus();
  assert.match(await page.getByRole("tooltip").innerText(), /fix\/duration-format/u);
});

chromiumTest("the short connection status and Retry share the full translated alert", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const banner = page.locator('.c-banner--in-header:has([role="alert"])');
  const help = page.getByRole("tooltip");
  for (const language of ["en", "de"]) {
    const url = new globalThis.URL("messages.html", import.meta.url);
    url.searchParams.set("lang", language);
    await page.goto(url.href);
    const alert = await banner.getByRole("alert").innerText();
    assert.match(alert, language === "en" ? /browser connection/u : /Browser-Verbindung/u);
    for (const target of [banner.locator(".c-banner-short"), banner.getByRole("button")]) {
      await target.hover();
      assert.equal(await help.innerText(), alert);
      assert.equal(await help.getAttribute("lang"), language);
      await page.keyboard.press("Escape");
      assert.ok(await help.isHidden());
    }
  }
});

chromiumTest("the editable run viewer adopts browser titles from shared specimens", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(new globalThis.URL("run-viewer.html", import.meta.url).href);
  assert.equal(await page.locator("main [title]").count(), 0);
  await page.evaluate(() => {
    const button = document.createElement("button");
    button.textContent = "Sample action";
    button.title = "Supplementary help";
    document.querySelector("main")?.prepend(button);
  });
  const button = page.getByRole("button", { name: "Sample action" });
  await button.hover();
  assert.equal(await button.getAttribute("title"), null);
  assert.equal(await page.getByRole("tooltip").innerText(), "Supplementary help");
  await button.evaluate((node) => node.setAttribute("title", "Updated help"));
  assert.equal(await page.getByRole("tooltip").innerText(), "Updated help");
  await button.evaluate((node) => node.setAttribute("title", ""));
  assert.ok(await page.getByRole("tooltip").isHidden());
  await button.evaluate((node) => {
    if (!(node instanceof window.HTMLElement)) throw new Error("Expected a tooltip anchor");
    node.dataset.referenceTip = "Authored help";
    node.setAttribute("title", "Legacy help");
  });
  await page.mouse.move(0, 0);
  await button.hover();
  assert.equal(await page.getByRole("tooltip").innerText(), "Authored help");
  await button.evaluate((node) => node.setAttribute("title", ""));
  assert.equal(await page.getByRole("tooltip").innerText(), "Authored help");
});

chromiumTest(
  "long tooltip stays inside a short viewport after a previous edge anchor",
  async (t) => {
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 320, height: 225 } });
    await page.goto(new globalThis.URL("editor-markdown.html", import.meta.url).href);
    await page.evaluate(() => {
      const row = document.createElement("div");
      row.style.cssText =
        "position:fixed;inset:95px 5px auto;display:flex;justify-content:space-between;z-index:500";
      for (const [label, value] of [
        ["Long help", "Read the reference for more details. ".repeat(24)],
        ["Edge help", "Short text"],
      ]) {
        const button = document.createElement("button");
        button.textContent = label;
        button.dataset.referenceTip = value;
        row.append(button);
      }
      document.body.append(row);
    });
    await page.getByRole("button", { name: "Edge help" }).hover();
    await page.getByRole("button", { name: "Long help" }).hover();
    const tip = page.getByRole("tooltip");
    const rect = await tip.boundingBox();
    assert.ok(rect && rect.x >= 0 && rect.x + rect.width <= 320);
    assert.ok(rect.y >= 0 && rect.y + rect.height <= 225);
  },
);

for (const engine of engines) {
  test(engine.name() + " restores tooltip descriptions when keyboard focus leaves", async (t) => {
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.goto(new globalThis.URL("editor-markdown.html", import.meta.url).href);
    await page.evaluate(() => {
      const fixture = document.createElement("div");
      fixture.innerHTML = `
        <p id="existing-help">Existing description</p>
        <input aria-label="Before help" />
        <input aria-label="With help" aria-describedby="existing-help" data-reference-tip="More information" />
        <input aria-label="After help" />`;
      document.body.prepend(fixture);
    });
    await page.mouse.move(700, 500);
    await page.getByRole("textbox", { name: "Before help", exact: true }).focus();
    await page.keyboard.press("Tab");
    const anchor = page.getByRole("textbox", { name: "With help", exact: true });
    const tip = page.getByRole("tooltip");
    assert.equal(await tip.innerText(), "More information");
    assert.equal(
      await anchor.getAttribute("aria-describedby"),
      "existing-help reference-help-tooltip",
    );
    await page.keyboard.press("Tab");
    assert.ok(
      await page
        .getByRole("textbox", { name: "After help", exact: true })
        .evaluate((node) => node.matches(":focus")),
    );
    assert.ok(await tip.isHidden());
    assert.equal(await anchor.getAttribute("aria-describedby"), "existing-help");
  });

  test(engine.name() + " tooltip dismisses before the modal on Escape", async (t) => {
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(2500);
    await page.goto(new globalThis.URL("workspace.html", import.meta.url).href);
    await page.locator(".cmpModelChip").first().click();
    const dialog = page.getByRole("dialog", { name: "Choose a model" });
    const choice = dialog.getByRole("button", { name: "Local model", exact: true });
    await choice.evaluate((node) => {
      if (!(node instanceof window.HTMLElement)) throw new Error("Expected a tooltip anchor");
      node.dataset.referenceTip = "Runs on this device";
    });
    await choice.hover();
    const tip = dialog.getByRole("tooltip");
    assert.equal(await tip.innerText(), "Runs on this device");
    assert.ok(await choice.getAttribute("aria-describedby"));
    await page.keyboard.press("Escape");
    assert.ok(await tip.isHidden());
    assert.ok(await dialog.isVisible());
    assert.equal(await choice.getAttribute("aria-describedby"), null);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
  });

  test(
    engine.name() + " restores the composer chip after a pointer-opened model dialog",
    async (t) => {
      const browser = await engine.launch();
      t.after(() => browser.close());
      const page = await browser.newPage({ viewport: { width: 320, height: 844 } });
      await page.goto(new globalThis.URL("workspace.html", import.meta.url).href);
      for (const chip of await page.locator(".cmpModelChip").all()) {
        await chip.click();
        assert.ok(await page.locator("#models").isVisible());
        await page.keyboard.press("Escape");
        assert.ok(await chip.evaluate((node) => node.matches(":focus")));
      }
    },
  );
}
