import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DE_MESSAGES as de } from "@/lib/i18n-messages.de";
import { EN_MESSAGES as en, type MessageKey } from "@/lib/i18n-messages.en";
import { WIN_TYPES, type WindowType } from "../windows/WindowsRegistry";
import {
  HELP_CONTENT,
  HELP_COVERAGE,
  HELP_TOPICS,
  helpTopicForWindow,
  isHelpTopic,
  type HelpTopicContent,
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

function guideKeys(content: HelpTopicContent): readonly MessageKey[] {
  return [
    content.titleKey,
    content.summaryKey,
    ...content.pointKeys,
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
  it.each(WINDOW_TYPES)("decides whether the %s window has a guide", (type) => {
    const coverage = HELP_COVERAGE[type] as (typeof HELP_COVERAGE)[WindowType] | undefined;
    expect(coverage).toBeDefined();
  });

  it("lists only real window types", () => {
    expect(Object.keys(HELP_COVERAGE).sort()).toEqual([...WINDOW_TYPES].sort());
  });

  it("gives a reason for every window without a guide", () => {
    for (const type of WINDOW_TYPES) {
      const coverage = HELP_COVERAGE[type];
      if (coverage.kind === "excluded") {
        expect(coverage.reason.length, type).toBeGreaterThan(0);
        expect(helpTopicForWindow(type), type).toBeNull();
      } else {
        expect(isHelpTopic(coverage.topic), type).toBe(true);
        expect(helpTopicForWindow(type), type).toBe(coverage.topic);
      }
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
    const content = HELP_CONTENT[topic];
    expect(content.pointKeys.length).toBeGreaterThanOrEqual(2);
    expect(content.steps.length).toBeGreaterThanOrEqual(3);
    expect(content.steps.length).toBeLessThanOrEqual(6);
    const keys = guideKeys(content);
    expect(new Set(keys).size).toBe(keys.length);
    for (const key of keys) {
      expect(key.startsWith(`help.topic.${topic}.`), key).toBe(true);
      expect(en[key].trim().length, key).toBeGreaterThan(0);
      expect(de[key].trim().length, key).toBeGreaterThan(0);
      expect(en[key], key).not.toMatch(/lorem|ipsum|!/i);
      expect(de[key], key).not.toMatch(/lorem|ipsum|!/i);
    }
  });

  it.each([undefined, null, "", "Chat", "chat ", "../files", "help", "connector", 1, {}])(
    "rejects %s as a topic",
    (value) => {
      expect(isHelpTopic(value)).toBe(false);
    },
  );

  it.each(HELP_TOPICS)("shows every declared %s figure at its own step", (topic) => {
    const shown = HELP_CONTENT[topic].steps.flatMap((step, index) =>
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
    }
  });
});
