import {
  CLIENT_WINDOW_HELP_TOPICS,
  type ClientWindowHelpTopic,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import type { I18nTranslate } from "@/lib/i18n";
import {
  localizedWindowInstanceTitle as registryWindowInstanceTitle,
  localizedWindowTitle,
  type WindowType,
} from "../windows/WindowsRegistry";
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

export function isHelpTopic(value: unknown): value is HelpTopic {
  return typeof value === "string" && (HELP_TOPICS as readonly string[]).includes(value);
}

// Related windows that open the guide of the window they belong to.
export const RELATED_WINDOW_TOPICS = {
  qiRun: "quality",
  governedPullRequest: "governedGit",
  governedMerge: "governedGit",
  connector: "localKnowledge",
  figmaView: "figma",
  figmaJson: "figma",
  figmaImage: "figma",
} as const satisfies Partial<Record<WindowType, HelpTopic>>;

/**
 * Why a window has no guide yet. `helpItself`: the Help window. `placeholder`: the window only
 * announces a future feature, so there is nothing to explain. `notOpenable`: no control in today's UI
 * opens it; it only comes back from an older saved layout. `deferred`: a real window whose guide
 * follows after the left-rail windows (decided 2026-12-11, #4650).
 */
export type HelpExclusionReason = "helpItself" | "placeholder" | "notOpenable" | "deferred";

/**
 * Every window type that opens no guide, with the reason. The key type is exactly the windows left
 * over, so a new window type fails to compile until it gets a guide or a reason here. Only the
 * compiler and the coverage test read it, so it never reaches the product bundle.
 */
export const HELP_EXCLUSIONS: Readonly<
  Record<Exclude<WindowType, HelpTopic | keyof typeof RELATED_WINDOW_TOPICS>, HelpExclusionReason>
> = {
  help: "helpItself",
  resources: "placeholder",
  automations: "placeholder",
  mobile: "placeholder",
  notifications: "placeholder",
  plugins: "placeholder",
  browser: "notOpenable",
  project: "notOpenable",
  terminal: "deferred",
  commands: "deferred",
  runtime: "deferred",
  containerStatus: "deferred",
  review: "deferred",
  agents: "deferred",
  integ: "deferred",
  workspaceTrust: "deferred",
  updates: "deferred",
  search: "deferred",
  inspector: "deferred",
  activity: "deferred",
  problems: "deferred",
  debug: "deferred",
  relationships: "deferred",
  pdfCitationPreview: "deferred",
};

/** The guide topic of each Help window among `ids`, read before they close. */
export function helpTopicsByWindowId(
  ids: readonly string[],
  windowsById: ReadonlyMap<string, Pick<AppWindow, "type" | "cfg">>,
): ReadonlyMap<string, HelpTopic> {
  const topics = new Map<string, HelpTopic>();
  for (const id of ids) {
    const win = windowsById.get(id);
    const topic = win?.type === "help" ? win.cfg["topic"] : undefined;
    if (isHelpTopic(topic)) topics.set(id, topic);
  }
  return topics;
}

export function helpTopicForWindow(type: WindowType): HelpTopic | null {
  if (isHelpTopic(type)) return type;
  return (RELATED_WINDOW_TOPICS as Partial<Record<WindowType, HelpTopic>>)[type] ?? null;
}

/**
 * The title one open window shows: the registry's title for it, except a Help window, which names
 * the window its guide explains ("Help · Chat") so open guides stay apart in the header and the
 * window list.
 */
export function localizedWindowInstanceTitle(
  t: I18nTranslate,
  win: Pick<AppWindow, "type" | "cfg">,
): string {
  const topic = win.type === "help" ? win.cfg["topic"] : undefined;
  return isHelpTopic(topic)
    ? t("help.window.title", { label: localizedWindowTitle(t, topic) })
    : registryWindowInstanceTitle(t, win);
}
