import { useEffect, useReducer, useRef, type Dispatch } from "react";
import type { HelpTopic } from "./helpTopics";
import {
  IDLE_READING,
  reduceGuideReading,
  stepsReached,
  type GuideReadingAction,
  type GuideReadingState,
} from "./guideReading";
import { startGuideReadSession } from "./guideReadSession";

/**
 * The reading of one guide. A read session runs from the start of a reading until it finishes, is
 * stopped or its component goes away; pausing stays inside the session.
 */
export function useGuideReading(
  topic: HelpTopic,
  stepCount: number,
  segmentCount: number,
): readonly [GuideReadingState, Dispatch<GuideReadingAction>] {
  const [state, dispatch] = useReducer(
    (current: GuideReadingState, action: GuideReadingAction) =>
      reduceGuideReading(current, action, segmentCount),
    IDLE_READING,
  );
  const furthest = useRef(0);
  useEffect(() => {
    furthest.current = state.furthest;
  }, [state.furthest]);
  const active = state.status !== "idle";
  useEffect(() => {
    if (!active) return;
    const endSession = startGuideReadSession(topic, { mode: "text", stepCount });
    return (): void => {
      endSession(stepsReached(furthest.current, stepCount));
    };
  }, [active, topic, stepCount]);
  return [state, dispatch];
}
