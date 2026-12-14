import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DE_MESSAGES } from "@/lib/i18n-messages.de";
import { OPTIONAL_WIDGET_DE_MESSAGES as de } from "@/lib/i18n-messages.optional.de";
import {
  OPTIONAL_WIDGET_EN_MESSAGES as en,
  type OptionalWidgetMessageKey,
} from "@/lib/i18n-messages.optional.en";
import settingsMessages from "../widgets/panels/settings-i18n.messages.json";
import { WIN_TYPES, type WindowType } from "../windows/WindowsRegistry";
import { helpContent } from "./helpContent";
import {
  HELP_EXCLUSIONS,
  HELP_TOPICS,
  RELATED_WINDOW_TOPICS,
  helpTopicForWindow,
  isHelpTopic,
  type HelpTopic,
} from "./helpTopics";
import {
  HELP_FIGURE_LOCALES,
  HELP_FIGURES,
  helpFigurePath,
  type HelpFigureSpec,
} from "./helpFigures";

const PUBLIC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../public");
const WINDOW_TYPES = Object.keys(WIN_TYPES) as WindowType[];

// A PNG stores its pixel size in the IHDR chunk: width at byte 16, height at byte 20.
function pngSize(bytes: Buffer): { readonly width: number; readonly height: number } {
  expect(bytes.subarray(1, 4).toString("ascii")).toBe("PNG");
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function guideKeys(topic: HelpTopic): readonly OptionalWidgetMessageKey[] {
  const content = helpContent(topic);
  return [
    content.summaryKey,
    ...content.pointKeys,
    content.titleKey,
    content.leadKey,
    ...content.steps.flatMap((step) => [
      step.titleKey,
      step.bodyKey,
      ...(step.figure === undefined ? [] : [step.figure.captionKey]),
    ]),
    content.noteKey,
  ];
}

describe("help coverage (#4650)", () => {
  const exclusions: Readonly<Partial<Record<WindowType, string>>> = HELP_EXCLUSIONS;

  it.each(WINDOW_TYPES)("gives the %s window a guide or a reason, never both", (type) => {
    const topic = helpTopicForWindow(type);
    if (topic === null) expect(exclusions[type]).toMatch(/^\w+$/);
    else expect(exclusions[type]).toBeUndefined();
  });

  it("lists only real window types", () => {
    for (const type of [...Object.keys(HELP_EXCLUSIONS), ...Object.keys(RELATED_WINDOW_TOPICS)]) {
      expect(WINDOW_TYPES).toContain(type);
    }
  });

  it("explains every guide's own window with that guide", () => {
    for (const topic of HELP_TOPICS) {
      expect(WIN_TYPES[topic]).toBeDefined();
      expect(helpTopicForWindow(topic)).toBe(topic);
    }
  });

  it("opens the guide of the window a related window belongs to", () => {
    expect(helpTopicForWindow("connector")).toBe("localKnowledge");
    expect(helpTopicForWindow("qiRun")).toBe("quality");
    expect(helpTopicForWindow("governedPullRequest")).toBe("governedGit");
    expect(helpTopicForWindow("governedMerge")).toBe("governedGit");
    expect(helpTopicForWindow("figmaView")).toBe("figma");
    expect(helpTopicForWindow("figmaJson")).toBe("figma");
    expect(helpTopicForWindow("figmaImage")).toBe("figma");
  });

  it("has no guide for the Help window itself", () => {
    expect(helpTopicForWindow("help")).toBeNull();
  });
});

describe("help guides", () => {
  it.each(HELP_TOPICS)("writes a complete %s guide in German and English", (topic) => {
    const content = helpContent(topic);
    expect(content.pointKeys.length).toBeGreaterThanOrEqual(2);
    expect(content.steps.length).toBeGreaterThanOrEqual(3);
    expect(content.steps.length).toBeLessThanOrEqual(6);
    const keys = guideKeys(topic);
    expect(new Set(keys).size).toBe(keys.length);
    for (const key of keys) {
      expect(key.startsWith(`help.topic.${topic}.`), key).toBe(true);
      expect(en[key].trim().length, key).toBeGreaterThan(0);
      expect(de[key].trim().length, key).toBeGreaterThan(0);
      expect(en[key], key).not.toMatch(/lorem|ipsum|!/i);
      expect(de[key], key).not.toMatch(/lorem|ipsum|!/i);
    }
  });

  it("shows every guide text the catalogs ship", () => {
    const shipped = Object.keys(en).filter((key) => key.startsWith("help.topic."));
    const shown: readonly string[] = HELP_TOPICS.flatMap(guideKeys);
    expect([...shown].sort()).toStrictEqual(shipped.sort());
  });

  it.each([undefined, null, "", "Chat", "chat ", "../files", "help", "connector", 1, {}])(
    "rejects %s as a topic",
    (value) => {
      expect(isHelpTopic(value)).toBe(false);
    },
  );

  it.each(HELP_TOPICS)("shows every declared %s figure at its own step", (topic) => {
    const shown = helpContent(topic).steps.flatMap((step, index) =>
      step.figure === undefined ? [] : [{ step: index + 1, figure: step.figure }],
    );
    const declared: readonly HelpFigureSpec[] = HELP_FIGURES[topic];
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.map(({ step }) => step)).toEqual(declared.map(({ step }) => step));
    for (const { step, figure } of shown) {
      for (const locale of HELP_FIGURE_LOCALES) {
        expect(figure.src[locale]).toBe(helpFigurePath(topic, step, locale));
        const bytes = readFileSync(`${PUBLIC_DIR}${figure.src[locale]}`);
        expect(pngSize(bytes)).toEqual({ width: figure.width, height: figure.height });
      }
      // Each language shows its own interface, never a copy of the other one's picture.
      const [first, second] = HELP_FIGURE_LOCALES.map((locale) =>
        readFileSync(`${PUBLIC_DIR}${figure.src[locale]}`),
      );
      expect(second === undefined ? undefined : first?.equals(second), figure.src.de).toBe(false);
    }
  });
});

describe("help texts in both languages (#4651)", () => {
  const keys = (Object.keys(en) as OptionalWidgetMessageKey[]).filter((key) =>
    key.startsWith("help."),
  );
  const offending = (
    breaksRule: (key: OptionalWidgetMessageKey) => boolean,
  ): readonly OptionalWidgetMessageKey[] => keys.filter(breaksRule);

  it("reads the guides and everything around them", () => {
    expect(keys.length).toBeGreaterThan(HELP_TOPICS.flatMap(guideKeys).length);
  });

  it("translates every text instead of repeating the English one", () => {
    expect(offending((key) => de[key] === en[key])).toEqual([]);
  });

  it("fills the same values into both languages", () => {
    const values = (text: string): string => (text.match(/\{\w+\}/gu) ?? []).sort().join();
    expect(offending((key) => values(de[key]) !== values(en[key]))).toEqual([]);
  });

  it("addresses the German reader informally, as the rest of Keiko does", () => {
    expect(offending((key) => /\b(?:Sie|Ihnen|Ihr\w*)\b/u.test(de[key]))).toEqual([]);
  });

  // Only a control whose own label says Arbeitsbereich is named as it reads on the screen.
  it("calls the workspace by one name in German", () => {
    const labels = [
      de["figmaSnapshotWindow.screenCard.addToWorkspace"],
      DE_MESSAGES["window.type.workspaceTrust.title"],
      settingsMessages["settings.wallpaper.title"].de,
    ];
    const prose = (key: OptionalWidgetMessageKey): string =>
      labels.reduce((text, label) => text.replaceAll(label, ""), de[key]);
    expect(offending((key) => prose(key).includes("Arbeitsbereich"))).toEqual([]);
  });
});
