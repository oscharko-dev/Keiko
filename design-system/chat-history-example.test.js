import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { chromiumTest as test } from "./test-engines.js";

test("the chat history reference filters, renames, deletes and restores its sample chats", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(2500);
  await page.goto(new globalThis.URL("workspace.html#chat-history", import.meta.url).href);
  const history = page.locator("#chat-history");
  const search = history.getByRole("searchbox");
  await search.fill("work/shop");
  assert.ok(await history.getByText("Quarterly figures", { exact: true }).isHidden());
  await history.getByRole("button", { name: "Rename Why does the check fail?" }).press("Enter");
  const dialog = page.getByRole("dialog", { name: "Rename chat" });
  await dialog.getByRole("textbox").fill("Check result");
  await dialog.getByRole("button", { name: "Save" }).click();
  assert.ok(await history.getByText("Check result", { exact: true }).isVisible());
  await history.getByRole("checkbox", { name: "Select visible conversations" }).check();
  await history.getByRole("button", { name: "Delete selected (1)" }).click();
  assert.ok(await history.getByText("No matches", { exact: true }).isVisible());
  await history.getByRole("tab", { name: "Active 2" }).press("ArrowRight");
  assert.equal(
    await history.getByRole("tab", { name: "Deleted 1" }).getAttribute("aria-selected"),
    "true",
  );
  await history.getByRole("button", { name: "Restore Check result" }).click();
  assert.equal(
    await history.getByRole("tab", { name: "Deleted 0" }).getAttribute("aria-selected"),
    "true",
  );
  await search.clear();
  await history.getByRole("tab", { name: "Active 3" }).click();
  await history.getByRole("button", { name: "New" }).click();
  await page.getByRole("dialog", { name: "New chat" }).getByRole("textbox").fill("Sample chat");
  await page.getByRole("button", { name: "Save" }).click();
  assert.ok(await history.getByText("Sample chat", { exact: true }).isVisible());
});

test("the workspace reference loads an earlier message and reads the selected file", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(2500);
  await page.goto(new globalThis.URL("workspace.html", import.meta.url).href);
  await page.getByRole("button", { name: "Show earlier messages" }).press("Enter");
  const earlier = page.getByText("Review the payment terms first.", { exact: true });
  assert.ok(await earlier.isVisible());
  assert.ok(await earlier.evaluate((node) => node.matches(":focus")));
  const file = page.getByRole("button", { name: "format.test.ts · Unchanged" });
  await file.press("Enter");
  assert.equal(await file.getAttribute("aria-pressed"), "true");
  assert.equal(await page.locator("#file-name").innerText(), "format.test.ts");
  assert.match(await page.locator("#source").innerText(), /toBe/u);
  await page.getByRole("button", { name: "Review changes" }).click();
  assert.ok(await page.getByRole("dialog", { name: "format.ts" }).isVisible());
});

test("history tabs and repeated names keep distinct keyboard context", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(2500);
  await page.goto(new globalThis.URL("workspace.html#chat-history", import.meta.url).href);
  const history = page.locator("#chat-history");
  const active = history.getByRole("tab", { name: "Active 3" });
  await active.press("Alt+ArrowRight");
  assert.equal(await active.getAttribute("aria-selected"), "true");
  await history.getByRole("tab", { name: "Active 3" }).press("ArrowRight");
  const deleted = history.getByRole("tab", { name: "Deleted 0" });
  assert.equal(await deleted.getAttribute("aria-selected"), "true");
  await page.keyboard.press("Tab");
  assert.ok(
    await history
      .getByRole("tabpanel", { name: "Deleted 0" })
      .evaluate((node) => node.matches(":focus")),
  );
  await deleted.press("ArrowLeft");
  await page.keyboard.press("Tab");
  assert.ok(
    await history
      .getByRole("checkbox", { name: "Select visible conversations" })
      .evaluate((node) => node.matches(":focus")),
  );

  await history.getByRole("button", { name: "New" }).click();
  await page
    .getByRole("dialog", { name: "New chat" })
    .getByRole("textbox")
    .fill("Quarterly figures");
  await page.getByRole("button", { name: "Save" }).click();
  const names = history.getByRole("button", { name: "Rename Quarterly figures" });
  assert.equal(await names.count(), 2);
  const contexts = await names.evaluateAll((nodes) =>
    nodes.map((node) => {
      const id = node.getAttribute("aria-describedby");
      return id ? document.getElementById(id)?.textContent : null;
    }),
  );
  assert.ok(contexts.every(Boolean) && new Set(contexts).size === 2);
  await history.getByRole("button", { name: "Delete Quarterly figures" }).first().click();
  assert.match(await history.locator("#history-change").innerText(), /Moved to Deleted/u);
});
