import {
  CLIENT_WINDOW_HELP_TOPICS,
  type ClientWindowHelpTopic,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import type { I18nTranslate } from "@/lib/i18n";
import type { MessageKey } from "@/lib/i18n-messages.en";
import { localizedWindowTitle, type WindowType } from "../windows/WindowsRegistry";
import type { AppWindow } from "../windows/types";
import {
  HELP_FIGURES,
  helpFigurePath,
  type HelpFigureLocale,
  type HelpFigureSpec,
} from "./helpFigures";

/**
 * The windows that carry a help button and a shipped guide. A help topic is named after the
 * window type it explains, so the persisted `help` window cfg holds one value of this closed set,
 * the same set the Activity Log accepts. The annotation fails to compile for a topic that names no
 * window type.
 */
export const HELP_TOPICS: readonly (ClientWindowHelpTopic & WindowType)[] =
  CLIENT_WINDOW_HELP_TOPICS;
export type HelpTopic = ClientWindowHelpTopic;

export interface HelpFigure {
  /** One image per language, so a guide shows the window in the language it is read in. */
  readonly src: Readonly<Record<HelpFigureLocale, string>>;
  readonly width: number;
  readonly height: number;
  readonly captionKey: MessageKey;
}

export interface HelpStep {
  readonly titleKey: MessageKey;
  readonly bodyKey: MessageKey;
  readonly figure?: HelpFigure;
}

export interface HelpTopicContent {
  readonly titleKey: MessageKey;
  readonly summaryKey: MessageKey;
  readonly pointKeys: readonly MessageKey[];
  readonly leadKey: MessageKey;
  readonly steps: readonly HelpStep[];
  readonly noteKey: MessageKey;
}

// A real screenshot of the window, generated from the running product (#4652). Its size comes from the
// declaration the producer captures it by, so the guide reserves exactly the space it needs.
function figure(topic: HelpTopic, step: number, captionKey: MessageKey): HelpFigure {
  const specs: readonly HelpFigureSpec[] = HELP_FIGURES[topic];
  const spec = specs.find((entry) => entry.step === step);
  if (spec === undefined) throw new Error(`No help figure for ${topic} step ${String(step)}`);
  return {
    src: { en: helpFigurePath(topic, step, "en"), de: helpFigurePath(topic, step, "de") },
    width: spec.width,
    height: spec.height,
    captionKey,
  };
}

export const HELP_CONTENT: Readonly<Record<HelpTopic, HelpTopicContent>> = {
  chat: {
    titleKey: "help.topic.chat.title",
    summaryKey: "help.topic.chat.summary",
    pointKeys: ["help.topic.chat.point1", "help.topic.chat.point2", "help.topic.chat.point3"],
    leadKey: "help.topic.chat.lead",
    steps: [
      {
        titleKey: "help.topic.chat.step1.title",
        bodyKey: "help.topic.chat.step1.body",
        figure: figure("chat", 1, "help.topic.chat.step1.caption"),
      },
      { titleKey: "help.topic.chat.step2.title", bodyKey: "help.topic.chat.step2.body" },
      { titleKey: "help.topic.chat.step3.title", bodyKey: "help.topic.chat.step3.body" },
      {
        titleKey: "help.topic.chat.step4.title",
        bodyKey: "help.topic.chat.step4.body",
        figure: figure("chat", 4, "help.topic.chat.step4.caption"),
      },
      { titleKey: "help.topic.chat.step5.title", bodyKey: "help.topic.chat.step5.body" },
    ],
    noteKey: "help.topic.chat.note",
  },
  files: {
    titleKey: "help.topic.files.title",
    summaryKey: "help.topic.files.summary",
    pointKeys: ["help.topic.files.point1", "help.topic.files.point2", "help.topic.files.point3"],
    leadKey: "help.topic.files.lead",
    steps: [
      {
        titleKey: "help.topic.files.step1.title",
        bodyKey: "help.topic.files.step1.body",
        figure: figure("files", 1, "help.topic.files.step1.caption"),
      },
      { titleKey: "help.topic.files.step2.title", bodyKey: "help.topic.files.step2.body" },
      { titleKey: "help.topic.files.step3.title", bodyKey: "help.topic.files.step3.body" },
      { titleKey: "help.topic.files.step4.title", bodyKey: "help.topic.files.step4.body" },
      { titleKey: "help.topic.files.step5.title", bodyKey: "help.topic.files.step5.body" },
    ],
    noteKey: "help.topic.files.note",
  },
  chatHistory: {
    titleKey: "help.topic.chatHistory.title",
    summaryKey: "help.topic.chatHistory.summary",
    pointKeys: [
      "help.topic.chatHistory.point1",
      "help.topic.chatHistory.point2",
      "help.topic.chatHistory.point3",
    ],
    leadKey: "help.topic.chatHistory.lead",
    steps: [
      {
        titleKey: "help.topic.chatHistory.step1.title",
        bodyKey: "help.topic.chatHistory.step1.body",
        figure: figure("chatHistory", 1, "help.topic.chatHistory.step1.caption"),
      },
      {
        titleKey: "help.topic.chatHistory.step2.title",
        bodyKey: "help.topic.chatHistory.step2.body",
      },
      {
        titleKey: "help.topic.chatHistory.step3.title",
        bodyKey: "help.topic.chatHistory.step3.body",
      },
      {
        titleKey: "help.topic.chatHistory.step4.title",
        bodyKey: "help.topic.chatHistory.step4.body",
      },
      {
        titleKey: "help.topic.chatHistory.step5.title",
        bodyKey: "help.topic.chatHistory.step5.body",
      },
    ],
    noteKey: "help.topic.chatHistory.note",
  },
  codingHistory: {
    titleKey: "help.topic.codingHistory.title",
    summaryKey: "help.topic.codingHistory.summary",
    pointKeys: [
      "help.topic.codingHistory.point1",
      "help.topic.codingHistory.point2",
      "help.topic.codingHistory.point3",
    ],
    leadKey: "help.topic.codingHistory.lead",
    steps: [
      {
        titleKey: "help.topic.codingHistory.step1.title",
        bodyKey: "help.topic.codingHistory.step1.body",
        figure: figure("codingHistory", 1, "help.topic.codingHistory.step1.caption"),
      },
      {
        titleKey: "help.topic.codingHistory.step2.title",
        bodyKey: "help.topic.codingHistory.step2.body",
      },
      {
        titleKey: "help.topic.codingHistory.step3.title",
        bodyKey: "help.topic.codingHistory.step3.body",
      },
      {
        titleKey: "help.topic.codingHistory.step4.title",
        bodyKey: "help.topic.codingHistory.step4.body",
      },
      {
        titleKey: "help.topic.codingHistory.step5.title",
        bodyKey: "help.topic.codingHistory.step5.body",
      },
    ],
    noteKey: "help.topic.codingHistory.note",
  },
  memoria: {
    titleKey: "help.topic.memoria.title",
    summaryKey: "help.topic.memoria.summary",
    pointKeys: [
      "help.topic.memoria.point1",
      "help.topic.memoria.point2",
      "help.topic.memoria.point3",
    ],
    leadKey: "help.topic.memoria.lead",
    steps: [
      {
        titleKey: "help.topic.memoria.step1.title",
        bodyKey: "help.topic.memoria.step1.body",
        figure: figure("memoria", 1, "help.topic.memoria.step1.caption"),
      },
      { titleKey: "help.topic.memoria.step2.title", bodyKey: "help.topic.memoria.step2.body" },
      { titleKey: "help.topic.memoria.step3.title", bodyKey: "help.topic.memoria.step3.body" },
      { titleKey: "help.topic.memoria.step4.title", bodyKey: "help.topic.memoria.step4.body" },
      { titleKey: "help.topic.memoria.step5.title", bodyKey: "help.topic.memoria.step5.body" },
      { titleKey: "help.topic.memoria.step6.title", bodyKey: "help.topic.memoria.step6.body" },
    ],
    noteKey: "help.topic.memoria.note",
  },
  quality: {
    titleKey: "help.topic.quality.title",
    summaryKey: "help.topic.quality.summary",
    pointKeys: [
      "help.topic.quality.point1",
      "help.topic.quality.point2",
      "help.topic.quality.point3",
    ],
    leadKey: "help.topic.quality.lead",
    steps: [
      {
        titleKey: "help.topic.quality.step1.title",
        bodyKey: "help.topic.quality.step1.body",
        figure: figure("quality", 1, "help.topic.quality.step1.caption"),
      },
      { titleKey: "help.topic.quality.step2.title", bodyKey: "help.topic.quality.step2.body" },
      { titleKey: "help.topic.quality.step3.title", bodyKey: "help.topic.quality.step3.body" },
      { titleKey: "help.topic.quality.step4.title", bodyKey: "help.topic.quality.step4.body" },
      { titleKey: "help.topic.quality.step5.title", bodyKey: "help.topic.quality.step5.body" },
    ],
    noteKey: "help.topic.quality.note",
  },
  promptEnhancer: {
    titleKey: "help.topic.promptEnhancer.title",
    summaryKey: "help.topic.promptEnhancer.summary",
    pointKeys: [
      "help.topic.promptEnhancer.point1",
      "help.topic.promptEnhancer.point2",
      "help.topic.promptEnhancer.point3",
    ],
    leadKey: "help.topic.promptEnhancer.lead",
    steps: [
      {
        titleKey: "help.topic.promptEnhancer.step1.title",
        bodyKey: "help.topic.promptEnhancer.step1.body",
        figure: figure("promptEnhancer", 1, "help.topic.promptEnhancer.step1.caption"),
      },
      {
        titleKey: "help.topic.promptEnhancer.step2.title",
        bodyKey: "help.topic.promptEnhancer.step2.body",
      },
      {
        titleKey: "help.topic.promptEnhancer.step3.title",
        bodyKey: "help.topic.promptEnhancer.step3.body",
      },
      {
        titleKey: "help.topic.promptEnhancer.step4.title",
        bodyKey: "help.topic.promptEnhancer.step4.body",
      },
      {
        titleKey: "help.topic.promptEnhancer.step5.title",
        bodyKey: "help.topic.promptEnhancer.step5.body",
      },
    ],
    noteKey: "help.topic.promptEnhancer.note",
  },
  coding: {
    titleKey: "help.topic.coding.title",
    summaryKey: "help.topic.coding.summary",
    pointKeys: ["help.topic.coding.point1", "help.topic.coding.point2", "help.topic.coding.point3"],
    leadKey: "help.topic.coding.lead",
    steps: [
      {
        titleKey: "help.topic.coding.step1.title",
        bodyKey: "help.topic.coding.step1.body",
        figure: figure("coding", 1, "help.topic.coding.step1.caption"),
      },
      { titleKey: "help.topic.coding.step2.title", bodyKey: "help.topic.coding.step2.body" },
      { titleKey: "help.topic.coding.step3.title", bodyKey: "help.topic.coding.step3.body" },
      {
        titleKey: "help.topic.coding.step4.title",
        bodyKey: "help.topic.coding.step4.body",
        figure: figure("coding", 4, "help.topic.coding.step4.caption"),
      },
      { titleKey: "help.topic.coding.step5.title", bodyKey: "help.topic.coding.step5.body" },
      { titleKey: "help.topic.coding.step6.title", bodyKey: "help.topic.coding.step6.body" },
    ],
    noteKey: "help.topic.coding.note",
  },
  governedGit: {
    titleKey: "help.topic.governedGit.title",
    summaryKey: "help.topic.governedGit.summary",
    pointKeys: [
      "help.topic.governedGit.point1",
      "help.topic.governedGit.point2",
      "help.topic.governedGit.point3",
    ],
    leadKey: "help.topic.governedGit.lead",
    steps: [
      {
        titleKey: "help.topic.governedGit.step1.title",
        bodyKey: "help.topic.governedGit.step1.body",
      },
      {
        titleKey: "help.topic.governedGit.step2.title",
        bodyKey: "help.topic.governedGit.step2.body",
        figure: figure("governedGit", 2, "help.topic.governedGit.step2.caption"),
      },
      {
        titleKey: "help.topic.governedGit.step3.title",
        bodyKey: "help.topic.governedGit.step3.body",
      },
      {
        titleKey: "help.topic.governedGit.step4.title",
        bodyKey: "help.topic.governedGit.step4.body",
      },
      {
        titleKey: "help.topic.governedGit.step5.title",
        bodyKey: "help.topic.governedGit.step5.body",
      },
      {
        titleKey: "help.topic.governedGit.step6.title",
        bodyKey: "help.topic.governedGit.step6.body",
      },
    ],
    noteKey: "help.topic.governedGit.note",
  },
  editor: {
    titleKey: "help.topic.editor.title",
    summaryKey: "help.topic.editor.summary",
    pointKeys: ["help.topic.editor.point1", "help.topic.editor.point2", "help.topic.editor.point3"],
    leadKey: "help.topic.editor.lead",
    steps: [
      { titleKey: "help.topic.editor.step1.title", bodyKey: "help.topic.editor.step1.body" },
      {
        titleKey: "help.topic.editor.step2.title",
        bodyKey: "help.topic.editor.step2.body",
        figure: figure("editor", 2, "help.topic.editor.step2.caption"),
      },
      { titleKey: "help.topic.editor.step3.title", bodyKey: "help.topic.editor.step3.body" },
      { titleKey: "help.topic.editor.step4.title", bodyKey: "help.topic.editor.step4.body" },
      { titleKey: "help.topic.editor.step5.title", bodyKey: "help.topic.editor.step5.body" },
    ],
    noteKey: "help.topic.editor.note",
  },
  localKnowledge: {
    titleKey: "help.topic.localKnowledge.title",
    summaryKey: "help.topic.localKnowledge.summary",
    pointKeys: [
      "help.topic.localKnowledge.point1",
      "help.topic.localKnowledge.point2",
      "help.topic.localKnowledge.point3",
    ],
    leadKey: "help.topic.localKnowledge.lead",
    steps: [
      {
        titleKey: "help.topic.localKnowledge.step1.title",
        bodyKey: "help.topic.localKnowledge.step1.body",
        figure: figure("localKnowledge", 1, "help.topic.localKnowledge.step1.caption"),
      },
      {
        titleKey: "help.topic.localKnowledge.step2.title",
        bodyKey: "help.topic.localKnowledge.step2.body",
      },
      {
        titleKey: "help.topic.localKnowledge.step3.title",
        bodyKey: "help.topic.localKnowledge.step3.body",
      },
      {
        titleKey: "help.topic.localKnowledge.step4.title",
        bodyKey: "help.topic.localKnowledge.step4.body",
      },
      {
        titleKey: "help.topic.localKnowledge.step5.title",
        bodyKey: "help.topic.localKnowledge.step5.body",
      },
    ],
    noteKey: "help.topic.localKnowledge.note",
  },
  figma: {
    titleKey: "help.topic.figma.title",
    summaryKey: "help.topic.figma.summary",
    pointKeys: ["help.topic.figma.point1", "help.topic.figma.point2", "help.topic.figma.point3"],
    leadKey: "help.topic.figma.lead",
    steps: [
      { titleKey: "help.topic.figma.step1.title", bodyKey: "help.topic.figma.step1.body" },
      {
        titleKey: "help.topic.figma.step2.title",
        bodyKey: "help.topic.figma.step2.body",
        figure: figure("figma", 2, "help.topic.figma.step2.caption"),
      },
      { titleKey: "help.topic.figma.step3.title", bodyKey: "help.topic.figma.step3.body" },
      { titleKey: "help.topic.figma.step4.title", bodyKey: "help.topic.figma.step4.body" },
      { titleKey: "help.topic.figma.step5.title", bodyKey: "help.topic.figma.step5.body" },
    ],
    noteKey: "help.topic.figma.note",
  },
  settings: {
    titleKey: "help.topic.settings.title",
    summaryKey: "help.topic.settings.summary",
    pointKeys: [
      "help.topic.settings.point1",
      "help.topic.settings.point2",
      "help.topic.settings.point3",
    ],
    leadKey: "help.topic.settings.lead",
    steps: [
      {
        titleKey: "help.topic.settings.step1.title",
        bodyKey: "help.topic.settings.step1.body",
        figure: figure("settings", 1, "help.topic.settings.step1.caption"),
      },
      { titleKey: "help.topic.settings.step2.title", bodyKey: "help.topic.settings.step2.body" },
      { titleKey: "help.topic.settings.step3.title", bodyKey: "help.topic.settings.step3.body" },
      { titleKey: "help.topic.settings.step4.title", bodyKey: "help.topic.settings.step4.body" },
      { titleKey: "help.topic.settings.step5.title", bodyKey: "help.topic.settings.step5.body" },
    ],
    noteKey: "help.topic.settings.note",
  },
};

export function isHelpTopic(value: unknown): value is HelpTopic {
  return typeof value === "string" && (HELP_TOPICS as readonly string[]).includes(value);
}

/**
 * Why a window has no guide yet. `helpItself`: the Help window. `placeholder`: the window only
 * announces a future feature, so there is nothing to explain. `notOpenable`: no control in today's UI
 * opens it; it only comes back from an older saved layout. `deferred`: a real window whose guide
 * follows after the left-rail windows (owner decision 2026-12-11, #4650).
 */
export type HelpExclusionReason = "helpItself" | "placeholder" | "notOpenable" | "deferred";

export type HelpCoverage =
  | { readonly kind: "guide"; readonly topic: HelpTopic }
  | { readonly kind: "excluded"; readonly reason: HelpExclusionReason };

const guide = (topic: HelpTopic): HelpCoverage => ({ kind: "guide", topic });
const excluded = (reason: HelpExclusionReason): HelpCoverage => ({ kind: "excluded", reason });

/**
 * Every window type either opens a guide or names why it has none. The Record type makes a new
 * window type fail to compile until it is decided here, and the coverage test reads the same table.
 */
export const HELP_COVERAGE: Readonly<Record<WindowType, HelpCoverage>> = {
  chat: guide("chat"),
  files: guide("files"),
  chatHistory: guide("chatHistory"),
  codingHistory: guide("codingHistory"),
  memoria: guide("memoria"),
  quality: guide("quality"),
  qiRun: guide("quality"),
  promptEnhancer: guide("promptEnhancer"),
  coding: guide("coding"),
  governedGit: guide("governedGit"),
  governedPullRequest: guide("governedGit"),
  governedMerge: guide("governedGit"),
  editor: guide("editor"),
  localKnowledge: guide("localKnowledge"),
  connector: guide("localKnowledge"),
  figma: guide("figma"),
  figmaView: guide("figma"),
  figmaJson: guide("figma"),
  figmaImage: guide("figma"),
  settings: guide("settings"),
  help: excluded("helpItself"),
  resources: excluded("placeholder"),
  automations: excluded("placeholder"),
  mobile: excluded("placeholder"),
  notifications: excluded("placeholder"),
  plugins: excluded("placeholder"),
  browser: excluded("notOpenable"),
  project: excluded("notOpenable"),
  terminal: excluded("deferred"),
  commands: excluded("deferred"),
  runtime: excluded("deferred"),
  containerStatus: excluded("deferred"),
  review: excluded("deferred"),
  agents: excluded("deferred"),
  integ: excluded("deferred"),
  workspaceTrust: excluded("deferred"),
  updates: excluded("deferred"),
  search: excluded("deferred"),
  inspector: excluded("deferred"),
  activity: excluded("deferred"),
  problems: excluded("deferred"),
  debug: excluded("deferred"),
  relationships: excluded("deferred"),
  pdfCitationPreview: excluded("deferred"),
};

export function helpTopicForWindow(type: WindowType): HelpTopic | null {
  const coverage = HELP_COVERAGE[type];
  return coverage.kind === "guide" ? coverage.topic : null;
}

/**
 * The title one open window shows: its type's title, except a Help window, which names the window
 * its guide explains ("Help · Chat") so open guides stay apart in the header and the window list.
 */
export function localizedWindowInstanceTitle(
  t: I18nTranslate,
  win: Pick<AppWindow, "type" | "cfg">,
): string {
  const topic = win.type === "help" ? win.cfg["topic"] : undefined;
  return isHelpTopic(topic)
    ? t("help.window.title", { label: localizedWindowTitle(t, topic) })
    : localizedWindowTitle(t, win.type);
}
