// Every screenshot the shipped guides show (#4652). This module holds data only and imports nothing
// but a type, because three readers share it: the guides (helpContent.ts), the Playwright producer
// that captures the images, and the freshness gate that compares them with the manifest. The two
// tools load it outside the bundler.
import type { ClientWindowHelpTopic } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";

/** The languages a guide is captured in, one image each. */
export const HELP_FIGURE_LOCALES = ["en", "de"] as const;
export type HelpFigureLocale = (typeof HELP_FIGURE_LOCALES)[number];

export interface HelpFigureSpec {
  /** The guide step the figure illustrates, counted from 1 as the guide numbers it. */
  readonly step: number;
  /** The image's size in pixels; the guide reserves this space before the image loads. */
  readonly width: number;
  readonly height: number;
  /** A selector inside the window when the figure shows one region of it, e.g. the composer. */
  readonly region?: string;
}

const WINDOW_FIGURE = { width: 960, height: 640 } as const;

export const HELP_FIGURES = {
  chat: [
    { step: 1, ...WINDOW_FIGURE },
    { step: 4, width: 890, height: 147, region: ".composer" },
  ],
  files: [{ step: 1, ...WINDOW_FIGURE }],
  chatHistory: [{ step: 1, ...WINDOW_FIGURE }],
  codingHistory: [{ step: 1, ...WINDOW_FIGURE }],
  memoria: [{ step: 1, ...WINDOW_FIGURE }],
  quality: [{ step: 1, ...WINDOW_FIGURE }],
  promptEnhancer: [{ step: 1, width: 880, height: 720 }],
  coding: [
    { step: 1, ...WINDOW_FIGURE },
    { step: 4, width: 898, height: 151, region: ".composer" },
  ],
  governedGit: [{ step: 2, ...WINDOW_FIGURE }],
  editor: [{ step: 2, ...WINDOW_FIGURE }],
  localKnowledge: [{ step: 1, ...WINDOW_FIGURE }],
  figma: [{ step: 2, ...WINDOW_FIGURE }],
  settings: [{ step: 1, ...WINDOW_FIGURE }],
} as const satisfies Readonly<Record<ClientWindowHelpTopic, readonly HelpFigureSpec[]>>;

/** The path below public/ at which one figure ships, and the URL the guide loads it from. */
export function helpFigurePath(
  topic: ClientWindowHelpTopic,
  step: number,
  locale: HelpFigureLocale,
): string {
  return `/help/${locale}/${topic}-step${String(step)}.png`;
}
