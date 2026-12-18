import { describe, expect, it } from "vitest";
import { translateOptionalWidget } from "@/lib/optional-widget-i18n";
import {
  guideSegments,
  IDLE_READING,
  reduceGuideReading,
  stepsReached,
  type GuideReadingAction,
  type GuideReadingState,
} from "./guideReading";
import { helpContent } from "./helpContent";
import { HELP_TOPICS } from "./helpTopics";

const SEGMENTS = 4;

function run(...actions: readonly GuideReadingAction[]): GuideReadingState {
  return actions.reduce(
    (state, action) => reduceGuideReading(state, action, SEGMENTS),
    IDLE_READING,
  );
}

describe("guideSegments", () => {
  it.each(HELP_TOPICS)("covers the %s guide from its introduction to its note", (topic) => {
    const t = (key: Parameters<typeof translateOptionalWidget>[1], values?: object): string =>
      translateOptionalWidget("en", key, values as Record<string, string | number> | undefined);
    const content = helpContent(topic);
    const segments = guideSegments(content, t);
    expect(segments.map((segment) => segment.step)).toEqual([
      undefined,
      ...content.steps.map((_step, index) => index + 1),
      undefined,
    ]);
    expect(segments.map((segment) => segment.text)).toEqual([
      t(content.leadKey),
      ...content.steps.map((step) => t(step.bodyKey)),
      t(content.noteKey),
    ]);
  });
});

describe("reduceGuideReading", () => {
  it("reads every segment in order and finishes after the last one", () => {
    expect(run("start")).toMatchObject({ status: "reading", segment: 0, finished: false });
    expect(run("start", "read", "read", "read")).toMatchObject({ status: "reading", segment: 3 });
    expect(run("start", "read", "read", "read", "read")).toMatchObject({
      status: "idle",
      finished: true,
      furthest: 3,
    });
  });

  it("moves back and forth, also while paused, and keeps the furthest segment", () => {
    const back = run("start", "next", "next", "pause", "previous");
    expect(back).toMatchObject({ status: "paused", segment: 1, furthest: 2 });
    expect(reduceGuideReading(back, "resume", SEGMENTS)).toMatchObject({
      status: "reading",
      segment: 1,
    });
  });

  it("starts a segment anew on every move, also when the first one is repeated", () => {
    const first = run("start");
    const again = reduceGuideReading(first, "previous", SEGMENTS);
    expect(again.segment).toBe(0);
    expect(again.visit).not.toBe(first.visit);
  });

  it("keeps the place on pause and ignores a text that ended in the meantime", () => {
    const paused = run("start", "next", "pause");
    expect(paused.visit).toBe(run("start", "next").visit);
    expect(reduceGuideReading(paused, "read", SEGMENTS)).toBe(paused);
  });

  it("stops without calling the guide finished, and starts from the beginning again", () => {
    const stopped = run("start", "next", "next", "stop");
    expect(stopped).toMatchObject({ status: "idle", finished: false });
    expect(reduceGuideReading(stopped, "start", SEGMENTS)).toMatchObject({
      status: "reading",
      segment: 0,
      furthest: 0,
    });
  });

  it.each(["pause", "resume", "previous", "next", "read", "stop"] as const)(
    "ignores %s while nothing is read",
    (action) => {
      expect(reduceGuideReading(IDLE_READING, action, SEGMENTS)).toBe(IDLE_READING);
    },
  );
});

describe("stepsReached", () => {
  it.each([
    [0, 0],
    [1, 1],
    [5, 5],
    [6, 5],
  ])("counts segment %i of a five-step guide as %i steps", (furthest, steps) => {
    expect(stepsReached(furthest, 5)).toBe(steps);
  });
});
