import type { OptionalWidgetMessageKey } from "@/lib/i18n-messages.optional.en";
import type { HelpTopic } from "./helpTopics";

interface HelpFigure {
  readonly src: string;
  readonly width: number;
  readonly height: number;
  readonly captionKey: OptionalWidgetMessageKey;
}

export interface HelpStep {
  readonly titleKey: OptionalWidgetMessageKey;
  readonly bodyKey: OptionalWidgetMessageKey;
  readonly figure?: HelpFigure;
}

export interface HelpTopicContent {
  readonly titleKey: OptionalWidgetMessageKey;
  readonly summaryKey: OptionalWidgetMessageKey;
  readonly pointKeys: readonly OptionalWidgetMessageKey[];
  readonly leadKey: OptionalWidgetMessageKey;
  readonly steps: readonly HelpStep[];
  readonly noteKey: OptionalWidgetMessageKey;
}

// Real screenshots of the windows, shipped under public/help/. All are captured at the same size so
// the guide reserves their space before they load.
const FIGURE_WIDTH = 965;
const FIGURE_HEIGHT = 569;

/** Every guide has these steps. */
const COMMON_STEPS = ["1", "2", "3", "4", "5"] as const;
/** The guides with a sixth step, and those that open with a screenshot of their window. */
const SIX_STEP_TOPICS = [
  "memoria",
  "coding",
  "governedGit",
] as const satisfies readonly HelpTopic[];
const FIGURE_TOPICS = [
  "chat",
  "files",
  "coding",
  "localKnowledge",
] as const satisfies readonly HelpTopic[];

function memberOf<T extends HelpTopic>(topics: readonly T[], topic: HelpTopic): topic is T {
  const members: readonly HelpTopic[] = topics;
  return members.includes(topic);
}

function firstStepFigure(topic: HelpTopic): Pick<HelpStep, "figure"> {
  if (!memberOf(FIGURE_TOPICS, topic)) return {};
  return {
    figure: {
      src: `/help/${topic}.png`,
      width: FIGURE_WIDTH,
      height: FIGURE_HEIGHT,
      captionKey: `help.topic.${topic}.step1.caption`,
    },
  };
}

function guideSteps(topic: HelpTopic): readonly HelpStep[] {
  const steps = COMMON_STEPS.map((step): HelpStep => ({
    titleKey: `help.topic.${topic}.step${step}.title`,
    bodyKey: `help.topic.${topic}.step${step}.body`,
    ...(step === "1" ? firstStepFigure(topic) : {}),
  }));
  if (!memberOf(SIX_STEP_TOPICS, topic)) return steps;
  return [
    ...steps,
    { titleKey: `help.topic.${topic}.step6.title`, bodyKey: `help.topic.${topic}.step6.body` },
  ];
}

/**
 * The guide of one window. Its message keys follow one naming scheme and are checked against the
 * catalog by the compiler. The guides stay out of the first page load: only the lazily loaded Help
 * window and help tooltip import this module and the optional message catalogs.
 */
export function helpContent(topic: HelpTopic): HelpTopicContent {
  return {
    titleKey: `help.topic.${topic}.title`,
    summaryKey: `help.topic.${topic}.summary`,
    pointKeys: [
      `help.topic.${topic}.point1`,
      `help.topic.${topic}.point2`,
      `help.topic.${topic}.point3`,
    ],
    leadKey: `help.topic.${topic}.lead`,
    steps: guideSteps(topic),
    noteKey: `help.topic.${topic}.note`,
  };
}
