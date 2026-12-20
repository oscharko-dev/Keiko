// Each visual regression case can also produce a review artifact.
import assert from "node:assert/strict";
import { test } from "node:test";
// The public export contains neither tooling nor captures.
import { rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { chromium, type Browser, type Page } from "@playwright/test";
import { exportSite, readPublication } from "./export.ts";

interface Profile {
  mobile: boolean;
  colorScheme: "dark" | "light";
  directory: string;
  source: string;
}

async function visit(page: Page, source: string, slug: string): Promise<void> {
  await page.goto(pathToFileURL(join(source, slug + ".html")).href);
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
}

function encode(directory: string, name: string, input: Uint8Array): void {
  if (!process.env.KEIKO_SITE_PROOF) return;
  const encoder = process.env.KEIKO_SITE_WEBP;
  if (!encoder || !isAbsolute(encoder))
    throw new Error("Specify an absolute cwebp executable path in KEIKO_SITE_WEBP.");
  // Use a file so the synchronous encoder never waits for EOF on a full pipe.
  const source = join(directory, name + ".png");
  writeFileSync(source, input, { flag: "wx" });
  try {
    execFileSync(encoder, [
      "-quiet",
      "-lossless",
      "-m",
      "2",
      "-o",
      join(directory, name + ".webp"),
      "--",
      source,
    ]);
  } finally {
    rmSync(source);
  }
}

async function settle(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((done) => {
        window.requestAnimationFrame(() =>
          window.requestAnimationFrame(() => {
            done();
          }),
        );
      }),
  );
}

async function capturePages(page: Page, profile: Profile): Promise<void> {
  const { directory, source, mobile } = profile;
  const { posts } = await readPublication(import.meta.dirname);
  for (const slug of ["blog", ...posts, "docs", "index"]) {
    await visit(page, source, slug);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth),
      page.viewportSize()?.width,
      slug,
    );
    encode(directory, slug, await page.screenshot());
    if (slug === "docs") {
      await page.getByRole("searchbox").fill("proxy");
      encode(directory, "guide-search", await page.screenshot());
    }
  }
  if (mobile) {
    await page.locator(".sections summary").tap();
    encode(directory, "navigation", await page.screenshot());
    await page.keyboard.press("Escape");
  }
  await page.locator(".install summary").press("Enter");
  encode(directory, "install", await page.screenshot());
  await page.locator(".install summary").press("Enter");
}

async function captureSteps(page: Page, profile: Profile): Promise<void> {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.locator(".steps").first().waitFor();
  for (const key of ["workspace", "indexing", "citations", "workbench", "updates", "approval"]) {
    const figure = page.locator("figure." + key);
    await figure.evaluate((node) => {
      node.scrollIntoView({ block: "center" });
    });
    const frames: Buffer[] = [];
    for (const [index, control] of (await figure.locator(".steps button").all()).entries()) {
      if (profile.mobile) await control.tap();
      else await control.press("Enter");
      await settle(page);
      assert.equal(await control.getAttribute("aria-pressed"), "true");
      const area = await control.boundingBox();
      assert.ok(area && area.height >= 44 && area.width >= 44, key);
      const frame = await figure.locator(".scene").screenshot();
      assert.ok(!frames.some((previous) => previous.equals(frame)), key);
      frames.push(frame);
      encode(profile.directory, key + "-" + String(index + 1), await figure.screenshot());
    }
    assert.equal(frames.length, 3, key);
  }
  await page.locator(".handoff").evaluate((node) => {
    node.scrollIntoView({ block: "center" });
  });
  await settle(page);
  encode(profile.directory, "handoff", await page.screenshot());
  await page.getByRole("radio", { name: "Release owner" }).check();
  await settle(page);
  encode(profile.directory, "owner", await page.screenshot());
}

async function stills(browser: Browser, profile: Profile): Promise<void> {
  const page = await browser.newPage({
    viewport: profile.mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    deviceScaleFactor: 2,
    hasTouch: profile.mobile,
    isMobile: profile.mobile,
    colorScheme: profile.colorScheme,
    reducedMotion: "reduce",
  });
  try {
    await capturePages(page, profile);
    await captureSteps(page, profile);
  } finally {
    await page.close();
  }
}

// Drive a virtual reader's scroll for the recording only. Product animations
// keep their native clocks and all movement on the public page is user driven.
async function moveTo(page: Page, selector: string, duration: number): Promise<void> {
  await page.locator(selector).evaluate(async (node, ms) => {
    const start = window.scrollY;
    const rect = node.getBoundingClientRect();
    const distance = rect.top + (rect.height - window.innerHeight) / 2;
    const before = performance.now();
    await new Promise<void>((resolveFrame) => {
      function next(now: number): void {
        const part = Math.max(0, Math.min(1, (now - before) / ms));
        window.scrollTo(0, start + (distance * (1 - Math.cos(part * Math.PI))) / 2);
        if (part === 1) resolveFrame();
        else window.requestAnimationFrame(next);
      }
      window.requestAnimationFrame(next);
    });
  }, duration);
}

async function record(browser: Browser, profile: Profile): Promise<void> {
  const viewport = profile.mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 };
  const page = await browser.newPage({
    viewport,
    isMobile: profile.mobile,
    hasTouch: profile.mobile,
    colorScheme: profile.colorScheme,
    recordVideo: { dir: profile.source, size: viewport },
    reducedMotion: "no-preference",
  });
  const video = page.video();
  if (!video) throw new Error("Missing browser recording");
  try {
    await visit(page, profile.source, "index");
    if (profile.mobile) await moveTo(page, ".workspace", 1700);
    await page.waitForFunction(() => {
      const elapsed = document.querySelector(".workspace .elapsed")?.getAnimations()[0];
      return Number(elapsed?.currentTime) > 10700;
    });
    await moveTo(page, ".indexing", 2700);
    await moveTo(page, ".citations", 2300);
    await moveTo(page, ".handoff", 3600);
    await moveTo(page, ".workbench", 3600);
    await page.waitForFunction(() => {
      const result = document.querySelector(".workbench .playing .ok");
      return result && getComputedStyle(result).opacity === "1";
    });
    await settle(page);
  } finally {
    await page.close();
  }
  await video.saveAs(join(profile.directory, "tour.webm"));
}

async function capture(output: string): Promise<void> {
  await mkdir(output);
  const root = await mkdtemp(join(tmpdir(), "keiko-review-"));
  const source = join(root, "public");
  try {
    await exportSite(source);
    const browser = await chromium.launch();
    try {
      for (const mobile of [false, true]) {
        for (const colorScheme of ["light", "dark"] as const) {
          const directory = join(output, (mobile ? "mobile-" : "desktop-") + colorScheme);
          await mkdir(directory);
          const profile = { mobile, colorScheme, directory, source };
          await stills(browser, profile);
          if (process.env.KEIKO_SITE_PROOF) await record(browser, profile);
        }
      }
    } finally {
      await browser.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

await test("each demo has three distinct, reachable frames in both palettes on desktop and touch", async (t) => {
  const work = await mkdtemp(join(tmpdir(), "keiko-visual-"));
  t.after(() => rm(work, { recursive: true, force: true }));
  const destination = process.env.KEIKO_SITE_PROOF;
  await capture(destination ? resolve(destination) : join(work, "review"));
});
