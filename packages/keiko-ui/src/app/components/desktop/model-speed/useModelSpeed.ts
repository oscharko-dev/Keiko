"use client";

import { useEffect, useRef, useState } from "react";
import type { Dispatch, RefObject, SetStateAction } from "react";

import {
  modelSpeedLevel,
  observeModelText,
  startModelSpeedTrace,
  tickModelSpeed,
  timeToFirstTokenMs,
  type ModelSpeedLevel,
  type ModelSpeedThresholds,
  type ModelSpeedTrace,
} from "@/lib/model-speed";
import { useModelSpeedThresholds } from "./ModelSpeedThresholdsContext";

/** The indicator and the wait notice refresh once a second: calm, and enough for a clock. */
const MODEL_SPEED_TICK_MS = 1_000;

export interface ModelSpeedView {
  /** Since the model was asked; the wait notice shows it while nothing has arrived. */
  readonly elapsedMs: number;
  /** `waiting` until the first answer text arrived, `streaming` after. */
  readonly phase: "waiting" | "streaming";
  readonly firstTokenMs: number | undefined;
  readonly tokensPerSecond: number | undefined;
  readonly level: ModelSpeedLevel | undefined;
  readonly now: number;
}

interface MeterState {
  readonly key: string;
  readonly joinedInProgress: boolean;
  readonly trace: ModelSpeedTrace;
  readonly level: ModelSpeedLevel | undefined;
  readonly now: number;
}

function viewOf(state: MeterState): ModelSpeedView {
  const { trace, level, now } = state;
  const rate = trace.smoothedTokensPerSecond;
  return {
    elapsedMs: Math.max(0, now - trace.startedAt),
    phase: state.joinedInProgress || trace.firstTokenAt !== undefined ? "streaming" : "waiting",
    firstTokenMs: state.joinedInProgress ? undefined : timeToFirstTokenMs(trace),
    tokensPerSecond: rate,
    level: rate === undefined ? undefined : level,
    now,
  };
}

// One tick of a meter: ease the rate, settle the level, move the clock.
function tickMeter(
  current: MeterState | undefined,
  key: string,
  now: number,
  thresholds: ModelSpeedThresholds,
): MeterState | undefined {
  if (current?.key !== key) return current;
  const trace = tickModelSpeed(current.trace, now);
  const rate = trace.smoothedTokensPerSecond;
  const level =
    rate === undefined ? current.level : modelSpeedLevel(rate, thresholds, current.level);
  return { ...current, trace, level, now };
}

// Once a second while an answer is measured.
function useMeterTicks(
  key: string | undefined,
  thresholdsRef: RefObject<ModelSpeedThresholds>,
  setState: Dispatch<SetStateAction<MeterState | undefined>>,
): void {
  useEffect(() => {
    if (key === undefined) return undefined;
    const timer = setInterval(() => {
      const now = Date.now();
      setState((current) => tickMeter(current, key, now, thresholdsRef.current));
    }, MODEL_SPEED_TICK_MS);
    return (): void => {
      clearInterval(timer);
    };
  }, [key, thresholdsRef, setState]);
}

/**
 * Measures each model step from its cumulative provider count or, without those frames, the
 * displayed text. A positive first provider count proves output even if the zero frame was
 * coalesced. We missed its start, so we can measure subsequent growth but never the first wait.
 */
export function useModelSpeed(input: {
  readonly active: boolean;
  readonly answerKey: string | undefined;
  readonly chars: number;
  readonly providerCount?: boolean;
}): ModelSpeedView | undefined {
  const thresholds = useModelSpeedThresholds();
  const { active, answerKey, chars, providerCount } = input;
  const key = active && answerKey !== undefined ? answerKey : undefined;
  const [state, setState] = useState<MeterState | undefined>(undefined);
  const thresholdsRef = useRef(thresholds);
  thresholdsRef.current = thresholds;
  const charsRef = useRef(chars);
  charsRef.current = chars;

  // A new answer starts a new trace; an ended one drops it.
  useEffect(() => {
    if (key === undefined) {
      setState(undefined);
      return;
    }
    const now = Date.now();
    // Text already shown when a measurement starts (a step after a tool call) is its baseline.
    const baseline = charsRef.current;
    const trace = startModelSpeedTrace(now, baseline);
    const joinedInProgress = providerCount === true && trace.baselineChars > 0;
    setState((current) =>
      current?.key === key ? current : { key, trace, joinedInProgress, level: undefined, now },
    );
  }, [key, providerCount]);

  // The answer grew: note its length.
  useEffect(() => {
    if (key === undefined) return;
    const now = Date.now();
    const bounds = thresholdsRef.current;
    setState((current) => {
      if (current?.key !== key) return current;
      const trace = observeModelText(current.trace, chars, now);
      if (trace === current.trace) return current;
      const next = { ...current, trace };
      // The step can end before the next tick. Capture its first qualifying span immediately,
      // then keep smoothing on the clock so a burst never gets extra weight.
      return current.level === undefined ? tickMeter(next, key, now, bounds) : next;
    });
  }, [key, chars]);

  useMeterTicks(key, thresholdsRef, setState);

  return state === undefined || state.key !== key ? undefined : viewOf(state);
}
