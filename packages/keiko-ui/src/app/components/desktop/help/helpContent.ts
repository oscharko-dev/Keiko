import type { OptionalWidgetMessageKey } from "@/lib/i18n-messages.optional.en";
import type { HelpTopic } from "./helpTopics";

export interface HelpStep {
  readonly titleKey: OptionalWidgetMessageKey;
  readonly bodyKey: OptionalWidgetMessageKey;
}

export interface HelpTopicContent {
  readonly titleKey: OptionalWidgetMessageKey;
  readonly summaryKey: OptionalWidgetMessageKey;
  readonly pointKeys: readonly OptionalWidgetMessageKey[];
  readonly leadKey: OptionalWidgetMessageKey;
  readonly steps: readonly HelpStep[];
  readonly noteKey: OptionalWidgetMessageKey;
}

/** Every guide has these steps. */
const COMMON_STEPS = ["1", "2", "3", "4", "5"] as const;
/** The guides with a sixth step. */
const SIX_STEP_TOPICS = [
  "memoria",
  "coding",
  "governedGit",
] as const satisfies readonly HelpTopic[];

function memberOf<T extends HelpTopic>(topics: readonly T[], topic: HelpTopic): topic is T {
  const members: readonly HelpTopic[] = topics;
  return members.includes(topic);
}

function guideSteps(topic: HelpTopic): readonly HelpStep[] {
  const steps = COMMON_STEPS.map((step): HelpStep => ({
    titleKey: `help.topic.${topic}.step${step}.title`,
    bodyKey: `help.topic.${topic}.step${step}.body`,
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
