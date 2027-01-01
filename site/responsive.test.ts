import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { chromium, type Locator, type Page } from "@playwright/test";
import { exportSite, readPublication } from "./export.ts";

async function visit(page: Page, directory: string, slug: string): Promise<void> {
  await page.goto(pathToFileURL(join(directory, slug + ".html")).href);
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
}

const readerSpacing =
  "* {line-height: 1.5 !important; letter-spacing: .12em !important; word-spacing: .16em !important} p {margin-block-end: 2em !important}";

async function checkCommands(code: Locator, commands: readonly string[]): Promise<void> {
  const expected = commands.join("\n");
  assert.equal(await code.textContent(), expected);
  assert.equal(await code.innerText(), expected);
  assert.deepEqual(await code.locator(":scope > span").allTextContents(), commands);
  const lines = await code.evaluate((block) =>
    Array.from(block.children, (row) => {
      const range = document.createRange();
      range.selectNodeContents(row);
      return Array.from(range.getClientRects(), (rect) => rect.left);
    }),
  );
  for (const [first, ...wrapped] of lines) {
    assert.ok(first !== undefined);
    assert.ok(wrapped.every((left) => left > first));
  }
}

async function checkTerminal(page: Page, directory: string): Promise<void> {
  const installation = ["npm install -g @oscharko-dev/keiko", "keiko start"];
  await page.setViewportSize({ width: 240, height: 1400 });
  await visit(page, directory, "index");
  await page.locator(".install summary").press("Enter");
  await page.evaluate(() => {
    Object.defineProperty(window.navigator, "clipboard", {
      value: {
        writeText: (commands: string): Promise<void> => {
          document.documentElement.dataset.copied = commands;
          return Promise.resolve();
        },
      },
    });
  });
  await page.locator(".copy-command button").tap();
  assert.equal(await page.locator("html").getAttribute("data-copied"), installation.join("\n"));
  await checkCommands(page.locator(".install-box pre code"), installation);
  await visit(page, directory, "docs");
  await checkCommands(page.locator("#install pre code"), installation);
  const network = page.locator("#network pre code");
  await checkCommands(network.first(), [
    "npm config get @oscharko-dev:registry",
    "npm config get registry",
  ]);
  await checkCommands(network.last(), [
    "keiko stop",
    "npm install -g @oscharko-dev/keiko@latest",
    "keiko start",
  ]);
}

async function checkWorkbenchLabels(page: Page, directory: string): Promise<void> {
  await visit(page, directory, "index");
  await page.emulateMedia({ reducedMotion: "reduce" });
  for (const spaced of [false, true]) {
    if (spaced) await page.addStyleTag({ content: readerSpacing });
    for (const width of [240, 320]) {
      await page.setViewportSize({ width, height: 1400 });
      // The running and passed states share a grid cell. Both retain layout in reduced motion.
      const offsets = await page
        .locator(".workbench .body :is(.path, .command, .result) [data-licon]")
        .evaluateAll((icons) =>
          icons.map((icon) => {
            let text = icon.nextSibling;
            while (text && !text.textContent?.trim()) text = text.nextSibling;
            if (!text) throw new Error("Missing Workbench label");
            const range = document.createRange();
            range.selectNodeContents(text);
            const first = range.getClientRects()[0];
            const glyph = icon.getBoundingClientRect();
            if (!first?.height || !glyph.height) throw new Error("Missing Workbench geometry");
            return Math.abs(first.top + first.height / 2 - glyph.top - glyph.height / 2);
          }),
        );
      assert.equal(offsets.length, 6);
      assert.ok(
        offsets.every((offset) => offset < 4),
        [width, spaced, ...offsets].join(" "),
      );
    }
  }
}

async function checkDisclosure(page: Page): Promise<void> {
  const menu = page.locator("details.sections");
  const summary = menu.locator("summary");
  const repository = page.locator(".mast .repository");
  for (const width of [240, 320, 369, 608]) {
    await page.setViewportSize({ width, height: 640 });
    await page.locator("details.sections:not([open]) > summary").waitFor();
    assert.ok(await summary.locator('[data-licon="chevron"]').isVisible());
    assert.equal(await repository.isVisible(), false);
    await summary.tap();
    assert.equal(await menu.getByRole("link").count(), 5);
    await menu.getByRole("link", { name: "Enterprise" }).focus();
    await page.keyboard.press("Tab");
    assert.ok(await repository.evaluate((link) => link.matches(":focus")));
    await page.keyboard.press("Escape");
    assert.ok(await summary.evaluate((trigger) => trigger.matches(":focus")));
    assert.equal(await repository.isVisible(), false);
    await page.keyboard.press("Space");
    // The menu opens with the next frame: wait for the link instead of reading it at once.
    await repository.waitFor({ state: "visible" });
    await summary.tap();
  }
  await page.setViewportSize({ width: 609, height: 640 });
  await page.locator(".tools .repository").waitFor();
  assert.equal(await page.locator(".mast .repository").count(), 1);
  await repository.focus();
  await page.setViewportSize({ width: 320, height: 640 });
  await menu.locator(".repository:focus").waitFor();
  await page.setViewportSize({ width: 609, height: 640 });
  await page.locator(".tools .repository:focus").waitFor();
}

async function checkThemeRecovery(page: Page): Promise<void> {
  const theme = page.locator("#theme");
  const status = page.locator("#theme-status");
  const state = await theme.getAttribute("aria-pressed");
  await page.evaluate(() => {
    const save = window.localStorage.setItem.bind(window.localStorage);
    let denied = false;
    window.Storage.prototype.setItem = (key, value): void => {
      if (key === "keiko-site-theme" && !denied) {
        denied = true;
        throw new DOMException("Storage denied", "SecurityError");
      }
      save(key, value);
    };
  });
  await theme.tap();
  assert.notEqual(await theme.getAttribute("aria-pressed"), state);
  assert.equal(await status.getAttribute("role"), "status");
  assert.equal(await status.innerText(), "Theme applies to this page only.");
  const region = await status.boundingBox();
  assert.ok(region && region.width > 100 && region.height >= 14);
  assert.deepEqual(await page.evaluate(checkBounds), []);
  await theme.press("Space");
  assert.equal(await theme.getAttribute("aria-pressed"), state);
  assert.equal(await status.textContent(), "");
}

async function checkPrimaryActions(page: Page): Promise<void> {
  await page.setViewportSize({ width: 240, height: 640 });
  await checkThemeRecovery(page);
  await page.locator(".install summary").tap();
  assert.ok(await page.locator(".copy-command button").isVisible());
  for (const [label, query] of [
    ["Docs", "proxy"],
    ["Blog", "citation"],
  ] as const) {
    await page.locator(".tools").getByRole("link", { name: label }).tap();
    const field = page.getByRole("searchbox");
    await field.fill(query);
    await page.getByRole("button", { name: "Clear search" }).tap();
    assert.equal(await field.inputValue(), "");
    assert.ok(await field.evaluate((input) => input.matches(":focus")));
  }
}

function checkBounds(): string[] {
  const issues: string[] = [];
  if (document.documentElement.scrollWidth > window.innerWidth) issues.push("page overflow");
  const brand = document.querySelector(".mast .brand");
  if (!brand || brand.scrollWidth > brand.clientWidth + 1) issues.push("brand overflow");
  const citation = document.querySelector(".citation .extract strong");
  if (citation?.parentElement) {
    const text = document.createRange();
    text.selectNodeContents(citation);
    if (
      text.getBoundingClientRect().right >
      citation.parentElement.getBoundingClientRect().right - 2
    )
      issues.push("citation overflow");
  }
  return issues;
}

async function checkPublication(page: Page, directory: string): Promise<void> {
  const { posts } = await readPublication(import.meta.dirname);
  const issues: string[] = [];
  for (const slug of ["index", "docs", "blog", ...posts]) {
    await visit(page, directory, slug);
    for (const width of [240, 280, 320, 369, 390, 608, 609, 833, 992, 993, 1089, 1440]) {
      await page.setViewportSize({ width, height: 640 });
      const failures = await page.evaluate(checkBounds);
      for (const failure of failures) issues.push([slug, width, failure].join(" "));
      assert.equal(await page.locator(".tools :is(a:not(.repository), button):visible").count(), 3);
    }
    await page.addStyleTag({ content: readerSpacing });
    for (const width of [240, 320, 369]) {
      await page.setViewportSize({ width, height: 640 });
      const failures = await page.evaluate(checkBounds);
      for (const failure of failures) issues.push([slug, width, "text spacing", failure].join(" "));
    }
  }
  assert.deepEqual(issues, []);
}

async function checkTouchTargets(page: Page): Promise<void> {
  const controls = page.locator(".steps button, .playback");
  await controls.first().waitFor();
  for (const width of [240, 280, 320, 588, 625, 993, 1089]) {
    await page.setViewportSize({ width, height: 640 });
    const fits = await controls.evaluateAll((buttons) =>
      buttons.map((button) => {
        const { left, right } = button.getBoundingClientRect();
        return (
          button instanceof window.HTMLButtonElement &&
          button.offsetWidth >= 44 &&
          button.offsetHeight >= 44 &&
          left >= 0 &&
          right <= window.innerWidth
        );
      }),
    );
    assert.equal(fits.length, 24);
    assert.ok(fits.every(Boolean), String(width));
    const actions = await page.locator(".c-composer-bar").evaluateAll((bars) =>
      bars.map((bar) => {
        const plus = bar.querySelector('[data-licon="plus"]')?.getBoundingClientRect();
        const send = bar.querySelector(".c-composer-send")?.getBoundingClientRect();
        return Boolean(
          plus && send && Math.abs(plus.y + plus.height / 2 - send.y - send.height / 2) < 1,
        );
      }),
    );
    assert.deepEqual(actions, [true, true], "Composer actions at " + String(width));
  }
  await page.setViewportSize({ width: 240, height: 640 });
  const step = page.locator(".workbench .steps button").last();
  await step.tap();
  assert.equal(await step.getAttribute("aria-pressed"), "true");
  const playback = page.locator(".workbench .playback");
  await playback.press("Space");
  assert.equal(await step.getAttribute("aria-pressed"), null);
  assert.equal(await playback.getAttribute("data-state"), "playing");
}

async function kept(name: string, evidence: Promise<unknown>): Promise<void> {
  await evidence.catch((error: unknown) => {
    process.stderr.write(`evidence not kept: ${name}: ${String(error)}\n`);
  });
}

/**
 * Runs the check and, when it fails, leaves a trace and a picture of the page in `test-results/`,
 * which the workflow keeps. A failure that only a busy runner shows can then be read afterwards.
 */
async function withEvidence(page: Page, name: string, check: () => Promise<void>): Promise<void> {
  const { tracing } = page.context();
  await tracing.start({ screenshots: true, snapshots: true });
  try {
    await check();
  } catch (error) {
    const path = join("test-results", "site", name);
    // A page too broken for its own picture still fails with the check's error, not with that one.
    await kept(name, page.screenshot({ path: `${path}.png` }));
    await kept(name, tracing.stop({ path: `${path}.zip` }));
    throw error;
  }
  await tracing.stop();
}

await test("the publication keeps navigation and actions reachable at narrow widths", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "keiko-responsive-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "preview");
  await exportSite(directory);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const colorScheme of ["light", "dark"] as const) {
    const page = await browser.newPage({
      colorScheme,
      hasTouch: true,
      reducedMotion: "no-preference",
    });
    page.setDefaultTimeout(5000);
    await visit(page, directory, "index");
    await t.test(colorScheme + " product disclosure", () =>
      withEvidence(page, `disclosure-${colorScheme}`, () => checkDisclosure(page)),
    );
    await t.test(colorScheme + " demo controls", () => checkTouchTargets(page));
    await t.test(colorScheme + " primary actions", () => checkPrimaryActions(page));
    await t.test(colorScheme + " publication layout", () => checkPublication(page, directory));
    await t.test(colorScheme + " wrapped terminal commands", () => checkTerminal(page, directory));
    await t.test(colorScheme + " Workbench labels", () => checkWorkbenchLabels(page, directory));
    await page.close();
  }
});
