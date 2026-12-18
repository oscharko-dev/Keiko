import type { OptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import type {
  HelpAnswerSourceWire,
  HelpGuideWire,
} from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import type { HelpTopicContent } from "./helpContent";

/**
 * A part of a guide Keiko reads in one go: the introduction, one numbered step, or the closing note.
 * A segment's index therefore equals the number of steps reached, capped at the step count.
 */
export interface GuideSegment {
  /** The step's number; the introduction and the note have none. */
  readonly step?: number;
  readonly label: string;
  readonly title?: string;
  readonly text: string;
}

export function guideSegments(
  content: HelpTopicContent,
  t: OptionalWidgetTranslate,
): readonly GuideSegment[] {
  const count = content.steps.length;
  return [
    { label: t("help.orb.introduction"), text: t(content.leadKey) },
    ...content.steps.map((step, index) => ({
      step: index + 1,
      label: t("help.orb.step", { number: index + 1, count }),
      title: t(step.titleKey),
      text: t(step.bodyKey),
    })),
    { label: t("help.guide.noteLabel"), text: t(content.noteKey) },
  ];
}

/** The guide as the person reads it, in their language: all a question is answered from. */
export function guideText(content: HelpTopicContent, t: OptionalWidgetTranslate): HelpGuideWire {
  return {
    title: t(content.titleKey),
    lead: t(content.leadKey),
    steps: content.steps.map((step) => ({ title: t(step.titleKey), body: t(step.bodyKey) })),
    note: t(content.noteKey),
  };
}

/** What the guide marks: the segment with this index, the whole guide, or nothing. */
export type GuideMark = number | "guide" | null;

/** Where the part of the guide an answer rests on is marked. */
export function markOfSource(source: HelpAnswerSourceWire, stepCount: number): GuideMark {
  switch (source.kind) {
    case "step":
      return source.step;
    case "note":
      return stepCount + 1;
    case "guide":
      return "guide";
    case "none":
      return null;
  }
}

/** How many of the guide's steps a reading reached that came as far as segment `furthest`. */
export function stepsReached(furthest: number, stepCount: number): number {
  return Math.min(Math.max(furthest, 0), stepCount);
}

export interface GuideReadingState {
  readonly status: "idle" | "reading" | "paused";
  readonly segment: number;
  readonly furthest: number;
  /** Counts every move, so reading the same segment again starts it from its first word. */
  readonly visit: number;
  /** An idle reading that came to the end of the guide, as opposed to one not started or stopped. */
  readonly finished: boolean;
}

/** `read` reports that the current segment was read to its end. */
export type GuideReadingAction =
  "start" | "pause" | "resume" | "previous" | "next" | "read" | "stop";

export const IDLE_READING: GuideReadingState = {
  status: "idle",
  segment: 0,
  furthest: 0,
  visit: 0,
  finished: false,
};

function moveTo(state: GuideReadingState, segment: number): GuideReadingState {
  return {
    ...state,
    segment,
    furthest: Math.max(state.furthest, segment),
    visit: state.visit + 1,
  };
}

function advance(state: GuideReadingState, segmentCount: number): GuideReadingState {
  return state.segment + 1 < segmentCount
    ? moveTo(state, state.segment + 1)
    : { ...state, status: "idle", finished: true };
}

/** The reading of a guide with `segmentCount` segments after `action`. */
export function reduceGuideReading(
  state: GuideReadingState,
  action: GuideReadingAction,
  segmentCount: number,
): GuideReadingState {
  if (action === "start") return { ...IDLE_READING, status: "reading", visit: state.visit + 1 };
  // An idle reading has no position to move or pause.
  if (state.status === "idle") return state;
  switch (action) {
    case "pause":
      return { ...state, status: "paused" };
    case "resume":
      return { ...state, status: "reading" };
    case "previous":
      return moveTo(state, Math.max(0, state.segment - 1));
    case "next":
      return advance(state, segmentCount);
    case "read":
      return state.status === "reading" ? advance(state, segmentCount) : state;
    case "stop":
      return { ...state, status: "idle", finished: false };
  }
}
