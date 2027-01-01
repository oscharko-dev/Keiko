// How long a Knowledge Pod run has run, and about how long it still needs
// (design-system/knowledge-pods.html#long, "Rules for long runs"). One pure module decides it for
// the pod page and the pod list, so no surface invents its own estimate.
//
// The rules, in the order they apply:
//  - An estimate needs a total the indexer reports (passages to make searchable, or the page total
//    once known) and a series of readings of the same step of the same document.
//  - It appears only after two minutes of readings and five percent of the total.
//  - Rates are read between the moments the count advanced. The indexer stores passages in
//    batches, so the count stands still between batches and then jumps; a rate over a fixed
//    wall-clock window would swing with where the window cuts a batch and hide the estimate of a
//    healthy run for good (the 13-minute run of 2026-12-18 never showed one).
//  - It is hidden again while the recent rate differs from the steady rate by more than a third,
//    or while the count has stood still for more than a third longer than its usual pause between
//    advances: a stall, a slow search model or a sudden burst never shows as a confident number.
//  - It is rounded: minutes below an hour, quarter hours below four hours, hours above. Never a
//    seconds countdown.

/** One reading of a step: how much of its total was done at a moment. */
export interface RunReading {
  readonly at: number;
  readonly done: number;
}

/** The readings of one step of one document, against that step's total. */
export interface RunMeasure {
  readonly key: string;
  readonly total: number;
  readonly readings: readonly RunReading[];
}

export const ETA_MIN_OBSERVED_MS = 2 * 60_000;
export const ETA_MIN_FRACTION = 0.05;
export const ETA_MAX_RATE_DEVIATION = 1 / 3;
/** The recent rate is read over the last minute of readings. */
const ETA_RECENT_WINDOW_MS = 60_000;
/** Readings kept per step: ten minutes at one reading every two seconds. */
const ETA_MAX_READINGS = 300;
/** Numbers refresh at most every two seconds; closer readings add nothing. */
export const ETA_MIN_READING_GAP_MS = 2_000;

/**
 * Start a new series when the step or total changes, or the count or clock goes backwards.
 * Otherwise ignore readings less than two seconds apart.
 */
export function recordReading(
  measure: RunMeasure | undefined,
  key: string,
  total: number,
  reading: RunReading,
): RunMeasure {
  const last = measure?.readings.at(-1);
  if (measure?.key !== key || measure.total !== total || last === undefined) {
    return { key, total, readings: [reading] };
  }
  if (reading.done < last.done || reading.at < last.at) {
    return { key, total, readings: [reading] };
  }
  if (reading.at - last.at < ETA_MIN_READING_GAP_MS) return measure;
  const readings = [...measure.readings, reading];
  return { key, total, readings: readings.slice(-ETA_MAX_READINGS) };
}

function rate(from: RunReading, to: RunReading): number {
  const span = to.at - from.at;
  return span > 0 ? (to.done - from.done) / span : 0;
}

/** The first reading, then every reading at which the count rose: where the batches landed. */
function advancePoints(readings: readonly RunReading[]): readonly RunReading[] {
  const points: RunReading[] = [];
  for (const reading of readings) {
    const previous = points.at(-1);
    if (previous === undefined || reading.done > previous.done) points.push(reading);
  }
  return points;
}

/** The first and last readings, once they span two minutes and five percent of the total. */
export function observedLongEnough(
  measure: RunMeasure,
): { readonly first: RunReading; readonly last: RunReading } | undefined {
  const first = measure.readings[0];
  const last = measure.readings.at(-1);
  if (first === undefined || last === undefined || measure.total <= 0) return undefined;
  if (last.at - first.at < ETA_MIN_OBSERVED_MS) return undefined;
  if (last.done < measure.total * ETA_MIN_FRACTION || last.done >= measure.total) return undefined;
  return { first, last };
}

/**
 * The rates between advances. The series starts at the first advance, not the first reading, so
 * the moment a person opened the page inside a batch pause does not bend the rate.
 */
interface AdvanceRates {
  readonly steady: number;
  readonly recent: number;
  /** The usual pause between two advances. */
  readonly meanGap: number;
  readonly lastAdvance: RunReading;
}

function advanceRates(readings: readonly RunReading[]): AdvanceRates | undefined {
  const advances = advancePoints(readings).slice(1);
  const from = advances[0];
  const lastAdvance = advances.at(-1);
  if (from === undefined || lastAdvance === undefined || advances.length < 2) return undefined;
  const recentFrom =
    advances.findLast((point) => point.at <= lastAdvance.at - ETA_RECENT_WINDOW_MS) ?? from;
  return {
    steady: rate(from, lastAdvance),
    recent: rate(recentFrom, lastAdvance),
    meanGap: (lastAdvance.at - from.at) / (advances.length - 1),
    lastAdvance,
  };
}

function steadyEnough(rates: AdvanceRates, last: RunReading): boolean {
  if (Math.abs(rates.recent - rates.steady) > rates.steady * ETA_MAX_RATE_DEVIATION) return false;
  // A reading is taken every two seconds at most, so an advance is seen up to one gap late.
  const stillFor = last.at - rates.lastAdvance.at;
  return stillFor <= rates.meanGap * (1 + ETA_MAX_RATE_DEVIATION) + ETA_MIN_READING_GAP_MS;
}

/** Milliseconds still needed, or undefined while the rules above do not allow an estimate. */
export function remainingMs(measure: RunMeasure | undefined): number | undefined {
  const span = measure === undefined ? undefined : observedLongEnough(measure);
  if (measure === undefined || span === undefined) return undefined;
  const rates = advanceRates(measure.readings);
  if (rates === undefined || rates.steady <= 0 || !steadyEnough(rates, span.last)) return undefined;
  return (measure.total - span.last.done) / rates.steady;
}

/** A rounded span, in the units a person reads: never seconds. */
export type RoundedSpan =
  | { readonly unit: "under-minute" }
  | { readonly unit: "minutes"; readonly minutes: number }
  | { readonly unit: "hours"; readonly hours: number; readonly minutes: number };

const MINUTE = 60_000;

/** "About … left": minutes below an hour, quarter hours below four hours, then whole hours. */
export function roundRemaining(ms: number): RoundedSpan {
  const minutes = Math.max(1, Math.round(ms / MINUTE));
  if (minutes < 60) return { unit: "minutes", minutes };
  const quarters = Math.round(ms / (15 * MINUTE));
  if (quarters < 16)
    return { unit: "hours", hours: Math.floor(quarters / 4), minutes: (quarters % 4) * 15 };
  return { unit: "hours", hours: Math.round(ms / (60 * MINUTE)), minutes: 0 };
}

/** "Running for …" and "processed in …": whole minutes, never seconds. */
export function roundElapsed(ms: number): RoundedSpan {
  const minutes = Math.floor(Math.max(0, ms) / MINUTE);
  if (minutes < 1) return { unit: "under-minute" };
  if (minutes < 60) return { unit: "minutes", minutes };
  return { unit: "hours", hours: Math.floor(minutes / 60), minutes: minutes % 60 };
}
