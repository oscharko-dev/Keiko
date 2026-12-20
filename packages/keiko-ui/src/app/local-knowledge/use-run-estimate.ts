"use client";

// Keeps the readings of the step being measured and answers the estimate the rules allow. The
// readings follow the data the surface already polls; this hook adds no polling of its own.

import { useEffect, useState } from "react";
import { recordReading, remainingMs, type RunMeasure } from "./run-eta";

export interface MeasuredStep {
  readonly key: string;
  readonly done: number;
  readonly total: number;
}

function nextMeasures(
  current: ReadonlyMap<string, RunMeasure>,
  steps: ReadonlyMap<string, MeasuredStep>,
  at: number,
): ReadonlyMap<string, RunMeasure> {
  const next = new Map<string, RunMeasure>();
  for (const [owner, step] of steps) {
    next.set(
      owner,
      recordReading(current.get(owner), step.key, step.total, { at, done: step.done }),
    );
  }
  return next;
}

/**
 * The estimate per owner (a pod, or the one document on the pod page). `revision` changes whenever
 * new data arrived, so a stalled count still adds a reading and can hide the estimate again.
 */
export function useRunEstimates(
  steps: ReadonlyMap<string, MeasuredStep>,
  revision: unknown,
): ReadonlyMap<string, number> {
  const [measures, setMeasures] = useState<ReadonlyMap<string, RunMeasure>>(new Map());
  useEffect(() => {
    setMeasures((current) => nextMeasures(current, steps, Date.now()));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one reading per data revision; the step map is rebuilt with every render.
  }, [revision]);
  const estimates = new Map<string, number>();
  for (const [owner, measure] of measures) {
    const step = steps.get(owner);
    const ms = step?.key === measure.key ? remainingMs(measure) : undefined;
    if (ms !== undefined) estimates.set(owner, ms);
  }
  return estimates;
}
