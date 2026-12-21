// Reads what the illustrated handbook is made of (Issue #4711) from the modules that own it: the
// shipped guide texts, the order of the guides and the figures of the screenshot producer. The
// TypeScript sources are bundled and evaluated as they are, so no text is copied and none can drift.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { rolldown } from "rolldown";

const UI_SOURCE = "packages/keiko-ui/src";
const HANDBOOK_SOURCES = {
  topics: "packages/keiko-contracts/src/diagnostics.ts",
  guides: `${UI_SOURCE}/app/components/desktop/help/helpContent.ts`,
  en: `${UI_SOURCE}/lib/i18n-messages.optional.en.ts`,
  de: `${UI_SOURCE}/lib/i18n-messages.optional.de.ts`,
  figures: "tests/e2e/help-screenshots/helpFigures.ts",
};

/** Bundles each source on its own and returns the evaluated modules by name. */
async function evaluateSources(root) {
  const directory = await mkdtemp(join(tmpdir(), "keiko-handbook-sources-"));
  try {
    const build = await rolldown({
      cwd: root,
      input: Object.fromEntries(
        Object.entries(HANDBOOK_SOURCES).map(([name, path]) => [name, join(root, path)]),
      ),
      platform: "node",
      resolve: { extensionAlias: { ".js": [".ts", ".js"] } },
      onwarn: (warning) => {
        throw new Error(`Handbook source warning: ${warning.code}`);
      },
    });
    try {
      await build.write({ dir: directory, format: "esm", entryFileNames: "[name].mjs" });
    } finally {
      await build.close();
    }
    const modules = await Promise.all(
      Object.keys(HANDBOOK_SOURCES).map(async (name) => [
        name,
        await import(pathToFileURL(join(directory, `${name}.mjs`)).href),
      ]),
    );
    return Object.fromEntries(modules);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function messageReader(catalog, locale) {
  return (key) => {
    const text = catalog[key];
    if (typeof text !== "string" || text === "")
      throw new Error(`The handbook needs the ${locale} text of ${key}`);
    return text;
  };
}

function guideStep(step, index, topic, locale, { text, figures }) {
  const figure = figures.HELP_FIGURES[topic].find((candidate) => candidate.step === index + 1);
  return {
    title: text(step.titleKey),
    body: text(step.bodyKey),
    ...(figure === undefined
      ? {}
      : {
          figure: {
            path: figures.helpFigurePath(topic, figure.step, locale),
            width: figure.width,
            height: figure.height,
          },
        }),
  };
}

function chapter(topic, locale, context) {
  const guide = context.helpContent(topic);
  const steps = guide.steps.map((step, index) => guideStep(step, index, topic, locale, context));
  const placed = steps.filter((step) => step.figure !== undefined).length;
  if (placed !== context.figures.HELP_FIGURES[topic].length)
    throw new Error(`A figure of the ${topic} guide belongs to no step of it`);
  return {
    topic,
    title: context.text(guide.titleKey),
    summary: context.text(guide.summaryKey),
    lead: context.text(guide.leadKey),
    steps,
    noteLabel: context.text("help.guide.noteLabel"),
    note: context.text(guide.noteKey),
  };
}

/** One entry per language: every guide in the product's order, with its texts and its figures. */
export async function loadHandbook(root) {
  const { topics, guides, figures, en, de } = await evaluateSources(root);
  const catalogs = { en: en.OPTIONAL_WIDGET_EN_MESSAGES, de: de.OPTIONAL_WIDGET_DE_MESSAGES };
  return figures.HELP_FIGURE_LOCALES.map((locale) => {
    const context = {
      figures,
      helpContent: guides.helpContent,
      text: messageReader(catalogs[locale], locale),
    };
    return {
      locale,
      chapters: topics.CLIENT_WINDOW_HELP_TOPICS.map((topic) => chapter(topic, locale, context)),
    };
  });
}
