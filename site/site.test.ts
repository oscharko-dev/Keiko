import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { chromium, type Page } from "@playwright/test";
import { exportSite, productTokens, readPublication } from "./export.ts";

async function open(page: Page, directory: string): Promise<void> {
  await page.route("**/*", (route) => {
    const url = new globalThis.URL(route.request().url());
    const file = resolve(directory, url.pathname.slice(1));
    assert.equal(url.origin, "https://demo.test");
    assert.ok(file.startsWith(join(directory, "product") + sep));
    const contentType = file.endsWith(".js") ? "text/javascript" : undefined;
    return route.fulfill({
      path: file,
      contentType,
      headers: { "X-Content-Type-Options": "nosniff" },
    });
  });
  await page.goto("https://demo.test/product/index.html");
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
}

async function checkDiffCorners(page: Page): Promise<void> {
  const corners = await page.locator(".workbench .diff").evaluate((box) => {
    const added = box.querySelector("code:last-of-type");
    if (!added) throw new Error("Missing added line");
    const frame = window.getComputedStyle(box);
    const line = window.getComputedStyle(added);
    const border = Number.parseFloat(frame.borderBlockEndWidth);
    return {
      overflow: frame.overflow,
      inner: [line.borderEndStartRadius, line.borderEndEndRadius].map(Number.parseFloat),
      expected: [frame.borderEndStartRadius, frame.borderEndEndRadius].map(
        (radius) => Number.parseFloat(radius) - border,
      ),
    };
  });
  assert.equal(corners.overflow, "visible", "The diff must leave room for the pointer");
  assert.deepEqual(corners.inner, corners.expected, "The added line must fit both inner corners");
}

async function checkLayout(page: Page): Promise<void> {
  await page.addScriptTag({ path: createRequire(import.meta.url).resolve("axe-core/axe.min.js") });
  for (const width of [320, 390, 650, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    assert.equal(await page.locator(".demo").count(), 6);
    assert.equal(await page.locator(".playback:visible").count(), 0);
    assert.equal(await page.evaluate(() => document.getAnimations().length), 0);
    const aligned = await page.locator(".c-composer-bar").evaluateAll((bars) =>
      bars.map((bar) => {
        const mic = bar.querySelector('[data-licon="mic"]')?.getBoundingClientRect();
        const send = bar.querySelector(".c-composer-send")?.getBoundingClientRect();
        return Boolean(
          mic &&
          send &&
          Math.abs(mic.y + mic.height / 2 - send.y - send.height / 2) < 1 &&
          Math.abs(bar.getBoundingClientRect().right - send.right) < 1,
        );
      }),
    );
    assert.deepEqual(aligned, [true, true], `Composer alignment at ${String(width)}`);
    await checkDiffCorners(page);
    if (width !== 320 && width !== 1440) continue;
    await checkPage(page);
  }
}

async function checkRuleChoice(page: Page): Promise<void> {
  const count = page.getByRole("radio", { name: "Number of approvals" });
  const owner = page.getByRole("radio", { name: "Release owner" });
  assert.equal(await page.getByRole("radio").count(), 2);
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await count.focus();
    assert.ok(await count.isChecked());
    const height = await page.locator(".trail").evaluate((node) => node.clientHeight);
    await count.press("ArrowRight");
    assert.ok(await owner.isChecked());
    assert.match(await page.locator(".instruction").innerText(), /without the release owner/u);
    assert.equal(await page.locator(".trail").evaluate((node) => node.clientHeight), height);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    await owner.press("ArrowLeft");
    assert.ok(await count.isChecked());
    assert.match(await page.locator(".instruction").innerText(), /one approval/u);
    assert.equal(await page.evaluate(() => document.getAnimations().length), 0);
  }
}

async function checkNavigation(page: Page): Promise<void> {
  const nav = page.getByRole("navigation", { name: "Product" });
  const summary = page.locator("details.sections > summary");
  if (page.viewportSize()?.width === 320) {
    // Wait for the responsive disclosure to finish changing modes before pressing Enter.
    await page.locator("details.sections:not([open]) > summary").waitFor({ state: "visible" });
    assert.equal(await nav.isVisible(), false);
    await page.locator(".mast .brand").focus();
    await page.keyboard.press("Tab");
    assert.equal((await summary.innerText()).trim(), "Product");
    assert.ok(await summary.evaluate((el) => el.matches(":focus")));
    await page.keyboard.press("Enter");
    assert.equal(await nav.getByRole("link").count(), 4);
    for (const target of ["pods", "chat", "coding", "enterprise"]) {
      await page.keyboard.press("Tab");
      const link = nav.locator("a:focus");
      assert.ok((await link.getAttribute("href"))?.endsWith("#" + target));
    }
    await page.keyboard.press("Escape");
    assert.ok(await summary.evaluate((el) => el.matches(":focus")));
    assert.equal(await nav.isVisible(), false);
  } else {
    await nav.waitFor({ state: "visible" });
    assert.equal(await summary.isVisible(), false);
    assert.equal(await nav.getByRole("link").count(), 4);
  }
}

async function checkTextSpacing(page: Page): Promise<void> {
  const style = await page.addStyleTag({
    content: `
    * {line-height: 1.5 !important; letter-spacing: .12em !important; word-spacing: .16em !important}
    p {margin-block-end: 2em !important}
  `,
  });
  const width = await page.evaluate(() => document.documentElement.scrollWidth);
  await style.evaluate((el) => {
    el.parentNode?.removeChild(el);
  });
  assert.equal(width, 320, page.url());
}

async function checkProductStyles(page: Page): Promise<void> {
  const product = productTokens();
  const offBrand = await page.evaluate((css: string) => {
    const reference = document.createElement("iframe");
    reference.hidden = true;
    document.body.append(reference);
    const doc = reference.contentDocument;
    if (!doc) throw new Error("Missing font comparison document");
    const style = doc.createElement("style");
    style.textContent = css;
    doc.head.append(style);
    doc.documentElement.dataset.theme = document.documentElement.dataset.theme;
    const productStyle = doc.defaultView?.getComputedStyle(doc.documentElement);
    const websiteStyle = getComputedStyle(document.documentElement);
    const palette = [
      "--surface",
      "--bg",
      "--card",
      "--card-2",
      "--inset",
      "--fg",
      "--fg-muted",
      "--accent",
      "--accent-bright",
      "--shadow-pop",
      "--ok",
    ];
    const drift = palette.filter(
      (token) =>
        websiteStyle.getPropertyValue(token).trim() !==
        productStyle?.getPropertyValue(token).trim(),
    );
    const resolveFont = (name: string): string => {
      doc.body.style.fontFamily = "var(" + name + ")";
      return doc.defaultView?.getComputedStyle(doc.body).fontFamily ?? "";
    };
    const ui = resolveFont("--font-ui");
    const mono = resolveFont("--font-mono");
    reference.remove();
    const wrong = (selector: string, font: string): string[] =>
      Array.from(document.querySelectorAll(selector))
        .filter((el) => getComputedStyle(el).fontFamily !== font)
        .map((el) => el.tagName + "." + el.className);
    return [
      ...drift,
      ...wrong(
        "body,h1,h2,.label,.paper,.excerpt,.chat-title,.finder input,.prose,.stories h3,.instruction",
        ui,
      ),
      ...wrong("pre,code,.terminal,.source,.source-file", mono),
    ];
  }, product);
  assert.deepEqual(offBrand, [], page.url());
}

async function checkPage(page: Page): Promise<void> {
  if (page.viewportSize()?.width === 320) {
    await checkTextSpacing(page);
    await checkProductStyles(page);
  }
  assert.deepEqual(
    await page
      .locator("[data-licon]")
      .evaluateAll((icons) =>
        icons
          .filter((icon) => !icon.querySelector("svg > *"))
          .map((el) => el.getAttribute("data-licon")),
      ),
    [],
  );
  await checkNavigation(page);
  const failures = await page.evaluate(async () => {
    const result = await window.axe.run({
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] },
    });
    return result.violations.map((v) => [v.id, v.nodes.map((n) => n.target)]);
  });
  assert.deepEqual(failures, [], page.url());
}

async function checkLibrary(page: Page): Promise<void> {
  const scheme = await page.locator("html").getAttribute("data-theme");
  const publication = await readPublication(import.meta.dirname);
  for (const name of ["docs", "blog", ...publication.posts]) {
    await page.goto("https://demo.test/product/" + name + ".html");
    await page.addScriptTag({
      path: createRequire(import.meta.url).resolve("axe-core/axe.min.js"),
    });
    assert.equal(await page.locator("html").getAttribute("data-theme"), scheme);
    for (const width of [1440, 320]) {
      await page.setViewportSize({ width, height: 800 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, name);
      await checkPage(page);
    }
    if (name === "docs") {
      const searchRegion = page.getByRole("search");
      const search = searchRegion.getByRole("searchbox");
      await search.fill("missingzzz");
      assert.match(await searchRegion.getByRole("status").innerText(), /No matching guides/u);
      await search.press("Escape");
      assert.equal(await page.locator(".chapters a:visible").count(), 8);
      await search.fill("proxy");
      await search.press("Enter");
      await page.waitForURL("**/docs.html#network");
      await page.locator("#network:focus").waitFor();
    }
  }
}

async function checkThemePaint(page: Page): Promise<void> {
  // A complete style change must not briefly combine light ink with a light button.
  const switches = await page.evaluate(async () => {
    const theme = window.document.querySelector("#theme");
    if (!(theme instanceof window.HTMLButtonElement)) throw new Error("Missing theme control");
    const targets = Array.from(
      window.document.querySelectorAll(".install summary, .playback, .choices .c-btn"),
    );
    const read = (): string[] =>
      targets.map((el) => {
        const css = window.getComputedStyle(el);
        return [css.color, css.backgroundColor, css.borderTopColor].join("/");
      });
    const samples = [];
    for (let count = 0; count < 2; count++) {
      const previous = read();
      theme.click();
      const colors = new Set([read().join("|")]);
      const start = window.performance.now();
      do {
        await new Promise((resolve) => window.requestAnimationFrame(resolve));
        colors.add(read().join("|"));
      } while (window.performance.now() - start < 200);
      samples.push({ changed: read().some((ink, i) => ink !== previous[i]), count: colors.size });
    }
    return { samples, controls: targets.length };
  });
  assert.equal(switches.controls, 9);
  for (const sample of switches.samples) {
    assert.ok(sample.changed);
    assert.equal(
      sample.count,
      1,
      "The installation, playback and approval controls must switch together",
    );
  }
}

async function checkScroll(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1440, height: 900 });
  const offset = async (part: number): Promise<number> =>
    page.locator(".handoff").evaluate(async (el, part) => {
      const box = el.getBoundingClientRect();
      window.scrollBy(0, box.y + (box.height - window.innerHeight) * part);
      await new Promise((done) =>
        window.requestAnimationFrame(() => window.requestAnimationFrame(done)),
      );
      const line = el.querySelector(".trace");
      if (!line) throw new Error("Missing evidence connection");
      return Number.parseFloat(window.getComputedStyle(line).strokeDashoffset);
    }, part);
  const a = await offset(0.15);
  const b = await offset(0.55);
  const c = await offset(0.88);
  assert.ok(a > b && b > c, JSON.stringify({ a, b, c }));
  assert.ok(Math.abs((await offset(0.15)) - a) < 0.02);
}

async function waitForPlayback(
  page: Page,
  selector: string,
  state: "running" | "paused",
): Promise<void> {
  await page.waitForFunction(
    ({ selector, state }) => {
      const animations =
        window.document.querySelector(selector)?.getAnimations({ subtree: true }) ?? [];
      return animations.length > 0 && animations.every((effect) => effect.playState === state);
    },
    { selector, state },
  );
}

async function checkPlayback(page: Page): Promise<void> {
  await page.mouse.move(1, 1);
  for (const name of ["workspace", "citations", "workbench", "indexing", "updates", "approval"]) {
    const selector = "." + name + " .scene";
    const scene = page.locator(selector);
    await scene.evaluate((el) => {
      el.scrollIntoView({ block: "center" });
    });
    await waitForPlayback(page, selector, "running");
    await scene.hover();
    await waitForPlayback(page, selector, "paused");
    await page.mouse.move(1, 1);
    await waitForPlayback(page, selector, "running");
    const button = page.locator("." + name + " .playback");
    await button.focus();
    await waitForPlayback(page, selector, "paused");
    await button.press("Enter");
    await page.keyboard.press("Tab");
    await waitForPlayback(page, selector, "paused");
    await button.press("Space");
    await waitForPlayback(page, selector, "running");
    await scene.evaluate((el) => {
      el.getAnimations({ subtree: true }).forEach((effect) => {
        effect.currentTime = 12500;
      });
    });
    assert.equal(
      await scene.evaluate((el) =>
        Array.from(el.querySelectorAll("[data-show]:not([data-until])")).every(
          (n) => window.getComputedStyle(n).opacity === "1",
        ),
      ),
      true,
    );
  }
  await waitForPlayback(page, ".workspace .scene", "paused");
}

async function checkMotionPreference(page: Page): Promise<void> {
  await page.locator(".workbench .playback").press("Enter");
  await waitForPlayback(page, ".workbench .scene", "paused");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.waitForFunction(() => window.document.getAnimations().length === 0);
  assert.equal(await page.locator(".workbench figcaption:focus").count(), 1);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.locator(".workbench .playback").waitFor({ state: "visible" });
  assert.equal(await page.locator(".workbench [data-until]:visible").count(), 0);
  await page.locator(".workbench .playback").press("Space");
  await waitForPlayback(page, ".workbench .scene", "running");
  assert.equal(await page.locator(".updates .pointer:visible").count(), 0);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.waitForFunction(() => window.document.getAnimations().length === 0);
  assert.equal(await page.locator(".playback:visible").count(), 0);
  assert.equal(await page.locator(".draft [data-until]:visible").count(), 0);
}

await test("Static export works at a subpath and loads only local files", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "keiko-site-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "product");
  await exportSite(directory);
  await assert.rejects(exportSite(directory), { code: "EEXIST" });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const errors: string[] = [];
  for (const colorScheme of ["light", "dark"] as const) {
    const page = await browser.newPage({ colorScheme, reducedMotion: "reduce" });
    page.on("pageerror", (error) => errors.push(error.message));
    page.setDefaultTimeout(5000);
    await open(page, root);
    assert.equal(await page.locator("html").getAttribute("data-theme"), colorScheme);
    await page.locator(".install summary").press("Enter");
    assert.match(
      await page.locator("pre:visible").innerText(),
      /npm install -g @oscharko-dev\/keiko/u,
    );
    await checkRuleChoice(page);
    await checkLayout(page);
    await page.locator("#theme").press("Enter");
    assert.notEqual(await page.locator("html").getAttribute("data-theme"), colorScheme);
    await checkLibrary(page);
    await page.close();
  }
  const page = await browser.newPage({ reducedMotion: "no-preference" });
  page.setDefaultTimeout(5000);
  page.on("pageerror", (error) => errors.push(error.message));
  await open(page, root);
  await checkThemePaint(page);
  await checkScroll(page);
  await checkPlayback(page);
  await checkMotionPreference(page);
  const added = page.locator(".diff code").last();
  assert.ok(
    await added.evaluate((el) => {
      const css = window.getComputedStyle(el);
      return css.backgroundColor !== "rgba(0, 0, 0, 0)";
    }),
    "The added line must stay highlighted when a cursor joins the diff.",
  );
  assert.deepEqual(errors, []);
});
