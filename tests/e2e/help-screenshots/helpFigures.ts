// Every window picture the producer captures (#4652). The product's guides are text only (#4709); the
// pictures are for the illustrated handbook (#4711). This module holds data only.
import type { ClientWindowHelpTopic } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";

/** The languages a window is captured in, one image each. */
export const HELP_FIGURE_LOCALES = ["en", "de"] as const;
export type HelpFigureLocale = (typeof HELP_FIGURE_LOCALES)[number];

export interface HelpFigureSpec {
  /** The step of the window's guide the figure belongs to, counted from 1. */
  readonly step: number;
  /** The image's size in pixels; a capture of another size fails. */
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

/** The path of one figure below the producer's output folder. */
export function helpFigurePath(
  topic: ClientWindowHelpTopic,
  step: number,
  locale: HelpFigureLocale,
): string {
  return `${locale}/${topic}-step${String(step)}.png`;
}
