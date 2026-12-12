import { expect, test, type Locator, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ClientWindowHelpTopic } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import {
  HELP_FIGURE_LOCALES,
  HELP_FIGURES,
  helpFigurePath,
  type HelpFigureLocale,
  type HelpFigureSpec,
} from "../../../packages/keiko-ui/src/app/components/desktop/help/helpFigures.js";
import { workspaceStorageArgs } from "../support/workspace-storage.js";
import { FIXTURE_CONTENT } from "./fixture-content.js";
import { createDemoProject, FIXED_NOW, registerDemoProject } from "./fixtures.js";
import { SCENES, type Scene } from "./scenes.js";

const OUTPUT_ROOT =
  process.env.KEIKO_HELP_SCREENSHOT_DIR ?? join(process.cwd(), "packages/keiko-ui/public");
const WINDOW = { id: "help-figure", x: 40, y: 40, w: 960, h: 640, z: 1, max: false } as const;
const STABLE_CAPTURES = 3;

// Dates and numbers follow the browser's language, not Keiko's, so each guide gets the matching one.
const BROWSER_LOCALES: Readonly<Record<HelpFigureLocale, string>> = { en: "en-US", de: "de-DE" };

function figuresOf(topic: ClientWindowHelpTopic): readonly HelpFigureSpec[] {
  return HELP_FIGURES[topic];
}

async function seedShell(
  page: Page,
  locale: HelpFigureLocale,
  windows: readonly Record<string, unknown>[],
): Promise<void> {
  await page.addInitScript(
    ({ argument, storageKeys }) => {
      window.localStorage.setItem("keiko.locale", argument.locale);
      window.localStorage.setItem("keiko.theme", "dark");
      window.localStorage.setItem(storageKeys.workspace, JSON.stringify(argument.windows));
      window.localStorage.removeItem(storageKeys.connections);
    },
    await workspaceStorageArgs(page, { locale, windows }),
  );
}

async function openScene(
  page: Page,
  scene: Scene,
  topic: ClientWindowHelpTopic,
  locale: HelpFigureLocale,
  cfg: Readonly<Record<string, unknown>>,
): Promise<Locator> {
  await seedShell(page, locale, scene.railButton ? [] : [{ ...WINDOW, type: topic, cfg }]);
  await page.goto("/");
  if (scene.railButton !== undefined) {
    const name = scene.railButton[locale];
    await page.locator("nav.rail-left").getByRole("button", { name, exact: true }).click();
  }
  const frame = page.locator(".window");
  await expect(frame).toHaveCount(1);
  await expect(frame).toBeVisible();
  return frame;
}

/** The image once several captures in a row are identical, so nothing on it is still settling. */
async function settledCapture(target: Locator): Promise<Buffer> {
  let image: Buffer = Buffer.alloc(0);
  let equal = 0;
  await expect(async () => {
    const next = await target.screenshot({ animations: "disabled", caret: "hide", scale: "css" });
    equal = next.equals(image) ? equal + 1 : 1;
    image = next;
    expect(equal).toBeGreaterThanOrEqual(STABLE_CAPTURES);
  }).toPass({ intervals: [250], timeout: 30_000 });
  return image;
}

async function captureFigure(
  frame: Locator,
  topic: ClientWindowHelpTopic,
  figure: HelpFigureSpec,
  locale: HelpFigureLocale,
): Promise<void> {
  const target = figure.region === undefined ? frame : frame.locator(figure.region);
  const image = await settledCapture(target);
  const size = { width: image.readUInt32BE(16), height: image.readUInt32BE(20) };
  expect(size, `${topic} step ${String(figure.step)}`).toEqual({
    width: figure.width,
    height: figure.height,
  });
  const path = join(OUTPUT_ROOT, helpFigurePath(topic, figure.step, locale));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, image);
}

test.beforeAll(async ({ request }) => {
  createDemoProject();
  await registerDemoProject(request);
});

for (const locale of HELP_FIGURE_LOCALES) {
  test.describe(locale, () => {
    test.use({ locale: BROWSER_LOCALES[locale] });
    for (const topic of Object.keys(HELP_FIGURES) as ClientWindowHelpTopic[]) {
      test(topic, async ({ page, request }) => {
        const scene = SCENES[topic];
        const context = { page, request, content: FIXTURE_CONTENT[locale] };
        await page.clock.setFixedTime(FIXED_NOW);
        const cfg = (await scene.seed?.(context)) ?? {};
        const frame = await openScene(page, scene, topic, locale, cfg);
        await scene.stage(frame, context);
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        // Away from every control, so no hover state or tooltip lands on an image.
        await page.mouse.move(0, 0);
        for (const figure of figuresOf(topic)) await captureFigure(frame, topic, figure, locale);
      });
    }
  });
}
