// The model speed indicator's arithmetic (owner decision 2026-12-12): how fast the model answers
// right now, in tokens per second, and how long it took to start. Shared by the Chat and the Coding
// Workbench, which both read it from the answer text they already show, so no request carries any
// extra data. A token is estimated as four characters, the common rule of thumb for the BPE
// tokenizers behind OpenAI-compatible gateways; the indicator says "about" for that reason.
import type { ModelSpeedThresholds } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";

export {
  DEFAULT_MODEL_SPEED_THRESHOLDS,
  type ModelSpeedThresholds,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";

export const MODEL_SPEED_CHARS_PER_TOKEN = 4;
/** The rate is measured over this rolling window. */
export const MODEL_SPEED_WINDOW_MS = 5_000;
/**
 * No rate is shown before two observed lengths lie this far apart: one burst is no speed, and a
 * count may lag its text by up to one producer slice, an error that shrinks as the span grows.
 */
export const MODEL_SPEED_MIN_SPAN_MS = 2_000;
/** How much of each new measurement enters the shown rate: smooth, without lagging behind. */
export const MODEL_SPEED_SMOOTHING = 0.35;
/**
 * A level changes only once the rate is this far past the threshold, so the colour never flickers.
 * Five per cent is enough since the rate is measured between observed lengths (audit 2026-12-18):
 * a steady stream now reads within a few per cent of its truth, where the clock-based rate swung by
 * up to a quarter. A wider band would show a 19 tok/s stream as green under "green from 20".
 */
export const MODEL_SPEED_HYSTERESIS = 0.05;

export type ModelSpeedLevel = "fast" | "moderate" | "slow";

interface Sample {
  readonly at: number;
  readonly chars: number;
}

/** The rate holds still once the text has not grown this long: a pause is not a slow model. */
export const MODEL_SPEED_FREEZE_MS = 2_000;
/**
 * A gap between two text updates is a pause only when it is this many times longer than the
 * producer's typical (median) update interval so far. A producer that shows text in slices (the Coding
 * Workbench reads the runtime's history once per slice, which takes seconds in a large session)
 * otherwise read every slice as a pause and never showed a rate, while the Chat's token stream did.
 * The other side of this rule: several stalls in a row within one step become the rhythm and lower
 * the shown rate. A tool call or a new step starts a new measurement and is not affected.
 */
export const MODEL_SPEED_PAUSE_FACTOR = 3;
// Kept however old they are: without them a producer slower than the retention window has no
// interval to learn its rhythm from, and reads every slice as a pause again.
const MODEL_SPEED_RHYTHM_SAMPLES = 4;

/** What one stream has shown so far, as the meter keeps it. */
export interface ModelSpeedTrace {
  readonly startedAt: number;
  /** Text already shown when the measurement started; only growth beyond it counts. */
  readonly baselineChars: number;
  readonly firstTokenAt: number | undefined;
  readonly samples: readonly Sample[];
  readonly smoothedTokensPerSecond: number | undefined;
}

export function startModelSpeedTrace(startedAt: number, baselineChars = 0): ModelSpeedTrace {
  return {
    startedAt,
    baselineChars: Number.isFinite(baselineChars) ? Math.max(0, baselineChars) : 0,
    firstTokenAt: undefined,
    samples: [],
    smoothedTokensPerSecond: undefined,
  };
}

/** Notes the answer's total length at `at`; a shorter or equal length adds nothing. */
export function observeModelText(
  trace: ModelSpeedTrace,
  chars: number,
  at: number,
): ModelSpeedTrace {
  const last = trace.samples.at(-1);
  if (!Number.isFinite(chars) || chars <= (last?.chars ?? trace.baselineChars)) return trace;
  const recent = trace.samples.length - MODEL_SPEED_RHYTHM_SAMPLES;
  const kept = trace.samples.filter(
    (sample, index) => sample.at >= at - 2 * MODEL_SPEED_WINDOW_MS || index >= recent,
  );
  // Text from samples that left the window was counted already: the newest of them becomes the
  // baseline, so an answer resuming after a long pause counts only what it adds.
  const dropped = trace.samples.length - kept.length;
  const baselineChars =
    dropped > 0 ? (trace.samples[dropped - 1]?.chars ?? 0) : trace.baselineChars;
  return {
    ...trace,
    baselineChars,
    firstTokenAt: trace.firstTokenAt ?? at,
    samples: [...kept, { at, chars }],
  };
}

// How long a gap must be to count as a pause: the freeze, or a multiple of the producer's typical
// update interval so far (the median, so one close pair of updates never pins it near zero).
function pauseThresholdMs(gaps: readonly number[]): number {
  if (gaps.length === 0) return MODEL_SPEED_FREEZE_MS;
  const sorted = [...gaps].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
  return Math.max(MODEL_SPEED_FREEZE_MS, MODEL_SPEED_PAUSE_FACTOR * median);
}

// The sample the window starts at: the newest one at or before its start, else the oldest one. The
// sample of the first output is never a base, nor is the first one after a pause: each is written the
// moment the text starts (again), while every later count arrives on the producer's own interval, up
// to one interval after its text (audit 2026-12-18), so measuring from it under-reads by that lag
// over the whole first window. The first count after a pause also holds text from before it.
function windowBase(trace: ModelSpeedTrace, windowStart: number): Sample | undefined {
  let base: Sample | undefined;
  let previousAt: number | undefined;
  const gaps: number[] = [];
  for (const sample of trace.samples) {
    const gap = previousAt === undefined ? undefined : sample.at - previousAt;
    // A pause (a tool call, a thinking stretch) is no slow model: the rate starts again after it,
    // as `tickModelSpeed` held it still during it. A gap within the producer's own slice rhythm is
    // no pause, however long that rhythm is.
    const resumed = gap !== undefined && gap > pauseThresholdMs(gaps);
    if (gap !== undefined) gaps.push(gap);
    previousAt = sample.at;
    if (resumed || sample.at === trace.firstTokenAt) base = undefined;
    else if (base === undefined || sample.at <= windowStart) base = sample;
  }
  return base;
}

/**
 * The raw rate over the rolling window that ends at the newest sample; undefined before there is
 * enough to tell. It is measured between two observed lengths only (audit 2026-12-18): the text
 * that arrived after the window's first sample, over the time between that sample and the newest.
 * Measuring up to the clock instead counted time whose text had not arrived yet, so a provider at
 * exactly 20 tok/s read 18 and an answer's last reading sank after its end. `now` only bounds the
 * window; a pause therefore never lowers the rate (`tickModelSpeed` freezes it as well).
 */
export function rawTokensPerSecond(trace: ModelSpeedTrace, now: number): number | undefined {
  const latest = trace.samples.at(-1);
  if (latest === undefined || latest.at > now) return undefined;
  const base = windowBase(trace, latest.at - MODEL_SPEED_WINDOW_MS);
  if (base === undefined || base === latest) return undefined;
  const spanMs = latest.at - base.at;
  if (spanMs < MODEL_SPEED_MIN_SPAN_MS) return undefined;
  return (latest.chars - base.chars) / MODEL_SPEED_CHARS_PER_TOKEN / (spanMs / 1000);
}

/** One tick of the shown rate: the new measurement eased into the previous one. */
export function tickModelSpeed(trace: ModelSpeedTrace, now: number): ModelSpeedTrace {
  const latest = trace.samples.at(-1);
  if (latest !== undefined && now - latest.at > MODEL_SPEED_FREEZE_MS) return trace;
  const raw = rawTokensPerSecond(trace, now);
  if (raw === undefined) return trace;
  const previous = trace.smoothedTokensPerSecond;
  const smoothed =
    previous === undefined ? raw : previous + MODEL_SPEED_SMOOTHING * (raw - previous);
  return { ...trace, smoothedTokensPerSecond: smoothed };
}

/** The time to the first token, once there was one. */
export function timeToFirstTokenMs(trace: ModelSpeedTrace): number | undefined {
  return trace.firstTokenAt === undefined ? undefined : trace.firstTokenAt - trace.startedAt;
}

function plainLevel(rate: number, thresholds: ModelSpeedThresholds): ModelSpeedLevel {
  if (rate >= thresholds.fastTokensPerSecond) return "fast";
  if (rate < thresholds.slowTokensPerSecond) return "slow";
  return "moderate";
}

/**
 * The level a rate shows. With the level shown before, a rate near a threshold keeps it until it is
 * clearly past (`MODEL_SPEED_HYSTERESIS`), so a stream hovering at 20 tok/s does not blink.
 */
export function modelSpeedLevel(
  rate: number,
  thresholds: ModelSpeedThresholds,
  previous?: ModelSpeedLevel,
): ModelSpeedLevel {
  const margin = 1 + MODEL_SPEED_HYSTERESIS;
  const { fastTokensPerSecond: fast, slowTokensPerSecond: slow } = thresholds;
  if (previous === "fast" && rate >= fast / margin) return "fast";
  if (previous === "slow" && rate < slow * margin) return "slow";
  if (previous === "moderate") {
    if (rate >= fast * margin) return "fast";
    if (rate < slow / margin) return "slow";
    return "moderate";
  }
  return plainLevel(rate, thresholds);
}

/** Usually one decimal below ten and whole numbers above. Keep threshold crossings visible. */
export function formatTokensPerSecond(
  rate: number,
  locale: string,
  thresholds?: ModelSpeedThresholds,
): string {
  const digits = rate < 10 ? 1 : 0;
  // Rounding must not move the measured value across a boundary printed alongside it.
  let precision = digits;
  if (thresholds !== undefined) {
    const level = plainLevel(rate, thresholds);
    while (precision < 15 && plainLevel(Number(rate.toFixed(precision)), thresholds) !== level) {
      precision += 1;
    }
  }
  return new Intl.NumberFormat(locale, {
    maximumFractionDigits: precision,
    minimumFractionDigits: 0,
  }).format(rate);
}

/** A duration as a calm clock: "42 s" below a minute, "3:05" above, "1:02:05" above an hour. */
export function formatWaitDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${String(total)} s`;
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours > 0
    ? `${String(hours)}:${String(minutes).padStart(2, "0")}:${seconds}`
    : `${String(minutes)}:${seconds}`;
}

/** A first-token time with one decimal below a minute ("4.2 s"), as a clock above. */
export function formatFirstTokenTime(ms: number, locale: string): string {
  if (ms >= 60_000) return formatWaitDuration(ms);
  const seconds = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(ms / 1000);
  return `${seconds} s`;
}
