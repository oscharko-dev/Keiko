import {
  CLIENT_WINDOW_HELP_TOPICS,
  type ClientWindowHelpTopic,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import type { I18nTranslate } from "@/lib/i18n";
import type { MessageKey } from "@/lib/i18n-messages.en";
import { localizedWindowTitle, type WindowType } from "../windows/WindowsRegistry";
import type { AppWindow } from "../windows/types";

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
  readonly src: string;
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

// Real screenshots of the windows, shipped under public/help/. All are captured at the same size so
// the guide reserves their space before they load.
const FIGURE_WIDTH = 965;
const FIGURE_HEIGHT = 569;

function figure(topic: HelpTopic, captionKey: MessageKey): HelpFigure {
  return { src: `/help/${topic}.png`, width: FIGURE_WIDTH, height: FIGURE_HEIGHT, captionKey };
}

// The guide texts are placeholders until the real copy is written; every topic shares them so the
// final texts replace one key per sentence instead of four copies of the same filler.
function placeholderGuide(
  topic: HelpTopic,
  titleKey: MessageKey,
  related: HelpTopic,
): HelpTopicContent {
  return {
    titleKey,
    summaryKey: "help.placeholder.summary",
    pointKeys: ["help.placeholder.point1", "help.placeholder.point2", "help.placeholder.point3"],
    leadKey: "help.placeholder.lead",
    steps: [
      {
        titleKey: "help.placeholder.step1.title",
        bodyKey: "help.placeholder.step1.body",
        figure: figure(topic, "help.placeholder.step1.caption"),
      },
      {
        titleKey: "help.placeholder.step2.title",
        bodyKey: "help.placeholder.step2.body",
        figure: figure(related, "help.placeholder.step2.caption"),
      },
      { titleKey: "help.placeholder.step3.title", bodyKey: "help.placeholder.step3.body" },
    ],
    noteKey: "help.placeholder.note",
  };
}

export const HELP_CONTENT: Readonly<Record<HelpTopic, HelpTopicContent>> = {
  chat: placeholderGuide("chat", "help.topic.chat.title", "localKnowledge"),
  localKnowledge: placeholderGuide("localKnowledge", "help.topic.localKnowledge.title", "chat"),
  files: placeholderGuide("files", "help.topic.files.title", "coding"),
  coding: placeholderGuide("coding", "help.topic.coding.title", "files"),
};

export function isHelpTopic(value: unknown): value is HelpTopic {
  return typeof value === "string" && (HELP_TOPICS as readonly string[]).includes(value);
}
export function helpTopicForWindow(type: WindowType): HelpTopic | null {
  return isHelpTopic(type) ? type : null;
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
