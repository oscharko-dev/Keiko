import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "@playwright/test";
import { exportSite, readPublication } from "./export.ts";

async function preview(t: TestContext): Promise<(slug: string) => string> {
  const root = await mkdtemp(join(tmpdir(), "keiko-library-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = join(root, "public");
  await exportSite(output);
  return (slug: string): string => pathToFileURL(join(output, slug + ".html")).href;
}

await test("the guide follows the current desktop document workflow", async () => {
  const product = await readFile(
    new globalThis.URL(
      "../packages/keiko-ui/src/app/local-knowledge/local-knowledge-i18n.en.ts",
      import.meta.url,
    ),
    "utf8",
  );
  const docs = await readFile(join(import.meta.dirname, "docs.html"), "utf8");
  const section = (docs.split('id="knowledge"')[1]?.split("</section>")[0] ?? "")
    .replaceAll(/>\s+/gu, ">")
    .replaceAll(/\s+</gu, "<");
  let position = -1;
  for (const key of [
    "hub.create",
    "hub.kind.documents",
    "add.button",
    "pod.state.processing",
    "pod.state.ready",
    "pod.action.useInChat",
  ]) {
    const label = product.split('"localKnowledge.' + key + '": "')[1]?.split('"')[0];
    assert.ok(label, key);
    const next = section.indexOf(">" + label + "<", position + 1);
    assert.ok(next > position, label);
    position = next;
  }
  assert.doesNotMatch(section, /Index now|Select documents|Select folder/u);
});

await test("search supports keyboard navigation, narrow layouts and recovery", async (t) => {
  const url = await preview(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 320, height: 680 },
    reducedMotion: "reduce",
  });
  page.setDefaultTimeout(2500);
  await page.goto(url("blog"));
  const searchRegion = page.getByRole("search");
  const search = searchRegion.getByRole("searchbox");
  const cards = page.locator(".stories article:visible");
  const count = await cards.count();
  await search.fill("citation");
  assert.equal(await cards.count(), 1);
  assert.equal(await cards.locator("a").getAttribute("href"), "check-a-citation.html");
  await search.fill("workbench test");
  assert.equal(await cards.count(), 1);
  assert.equal(await cards.locator("a").getAttribute("href"), "test-a-rule.html");
  await search.fill("nonexistent");
  assert.match(await searchRegion.getByRole("status").innerText(), /No matching articles/u);
  await searchRegion.getByRole("button", { name: "Clear search" }).click();
  assert.equal(await cards.count(), count);
  assert.ok(await search.evaluate((el) => el.matches(":focus")));
  await search.fill("partly");
  await search.press("Enter");
  await page.waitForURL(url("partly-read"));
  await page.goto(url("docs"));
  await search.fill("PROXY");
  await search.press("Enter");
  await page.locator("#network:focus").waitFor();
  await search.press("Escape");
  assert.equal(await page.locator(".chapters a:visible").count(), 8);
});

await test("every guide and article is available without scripts", async (t) => {
  const url = await preview(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    javaScriptEnabled: false,
    viewport: { width: 320, height: 640 },
  });
  await page.goto(url("docs"));
  assert.equal(await page.locator(".chapters a:visible").count(), 8);
  await page.goto(url("blog"));
  const links = await page.locator(".stories a:visible").all();
  const publication = await readPublication(import.meta.dirname);
  assert.deepEqual(
    (await Promise.all(links.map((link) => link.getAttribute("href")))).sort(),
    publication.posts.map((name) => name + ".html").sort(),
  );
});

await test("the directory follows the reading position without rewriting links", async (t) => {
  const url = await preview(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1200, height: 800 },
    reducedMotion: "reduce",
  });
  page.setDefaultTimeout(2000);
  await page.goto(url("docs") + "#knowledge");
  const active = page.locator('.chapters [aria-current="location"]');
  assert.equal(await active.getAttribute("href"), "#knowledge");
  await page.locator("#workbench").evaluate((article) => {
    article.scrollIntoView();
  });
  await page.locator('.chapters [href="#workbench"][aria-current="location"]').waitFor();
  assert.equal(page.url(), url("docs") + "#knowledge");
  assert.equal(await page.evaluate(() => document.getAnimations().length), 0);
});

await test("files-only text citations can be checked without an in-app preview", async () => {
  const article = await readFile(join(import.meta.dirname, "check-a-citation.html"), "utf8");
  const docs = await readFile(join(import.meta.dirname, "docs.html"), "utf8");
  assert.match(article, /<strong>Files…<\/strong>/u);
  assert.match(article, /<code>Release guide\.txt<\/code>\s+in your text editor/u);
  assert.doesNotMatch(article, /open the citation/iu);
  assert.match(docs, /no preview[\s\S]*original document/iu);
});
