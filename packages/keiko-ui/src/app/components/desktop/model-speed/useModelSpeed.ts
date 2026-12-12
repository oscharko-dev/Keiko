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
export const MODEL_SPEED_TICK_MS = 1_000;

export interface ModelSpeedView {
  /** Since the model was asked; the wait notice shows it while nothing has arrived. */
  readonly elapsedMs: number;
  /** `waiting` until the first answer text arrived, `streaming` after. */
  readonly phase: "waiting" | "streaming";
  readonly firstTokenMs: number | undefined;
  readonly tokensPerSecond: number | undefined;
  readonly level: ModelSpeedLevel | undefined;
  /** When the answer text last grew; undefined before the first text. */
  readonly lastTextAt: number | undefined;
  readonly now: number;
}

interface MeterState {
  readonly key: string;
  readonly trace: ModelSpeedTrace;
  readonly level: ModelSpeedLevel | undefined;
  readonly now: number;
}

function viewOf(state: MeterState): ModelSpeedView {
  const { trace, level, now } = state;
  const rate = trace.smoothedTokensPerSecond;
  return {
    elapsedMs: Math.max(0, now - trace.startedAt),
    phase: trace.firstTokenAt === undefined ? "waiting" : "streaming",
    firstTokenMs: timeToFirstTokenMs(trace),
    tokensPerSecond: rate,
    level: rate === undefined ? undefined : level,
    lastTextAt: trace.samples.at(-1)?.at,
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
 * Measures one model answer while it is `active`: `chars` is the answer text shown so far (it only
 * grows), and a new `answerKey` starts a new measurement. Inactive, it measures nothing and returns
 * undefined, so the indicator is visible only while the model responds.
 */
export function useModelSpeed(input: {
  readonly active: boolean;
  readonly answerKey: string | undefined;
  readonly chars: number;
}): ModelSpeedView | undefined {
  const thresholds = useModelSpeedThresholds();
  const { active, answerKey, chars } = input;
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
    setState((current) =>
      current?.key === key
        ? current
        : { key, trace: startModelSpeedTrace(now, baseline), level: undefined, now },
    );
  }, [key]);

  // The answer grew: note its length.
  useEffect(() => {
    if (key === undefined) return;
    const now = Date.now();
    setState((current) =>
      current?.key === key
        ? { ...current, trace: observeModelText(current.trace, chars, now) }
        : current,
    );
  }, [key, chars]);

  useMeterTicks(key, thresholdsRef, setState);

  return state === undefined || state.key !== key ? undefined : viewOf(state);
}
