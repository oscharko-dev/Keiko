// The model speed indicator's arithmetic (owner decision 2026-12-12): how fast the model answers
// right now, in tokens per second, and how long it took to start. Shared by the Chat and the Coding
// Workbench, which both read it from the answer text they already show, so no request carries any
// extra data. A token is estimated as four characters, the common rule of thumb for the BPE
// tokenizers behind OpenAI-compatible gateways; the indicator says "about" for that reason.
import {
  DEFAULT_MODEL_SPEED_THRESHOLDS,
  isModelSpeedThresholds,
  type ModelSpeedThresholds,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";

export { DEFAULT_MODEL_SPEED_THRESHOLDS, type ModelSpeedThresholds };

export const MODEL_SPEED_CHARS_PER_TOKEN = 4;
/** The rate is measured over this rolling window. */
export const MODEL_SPEED_WINDOW_MS = 5_000;
/** No rate is shown before the answer has streamed this long: one burst is no speed. */
export const MODEL_SPEED_MIN_SPAN_MS = 1_000;
/** How much of each new measurement enters the shown rate: smooth, without lagging behind. */
export const MODEL_SPEED_SMOOTHING = 0.35;
/** A level changes only once the rate is this far past the threshold, so the colour never flickers. */
export const MODEL_SPEED_HYSTERESIS = 0.1;

export type ModelSpeedLevel = "fast" | "moderate" | "slow";

interface Sample {
  readonly at: number;
  readonly chars: number;
}

/** The rate holds still once the text has not grown this long: a pause is not a slow model. */
export const MODEL_SPEED_FREEZE_MS = 2_000;
/** The indicator hides once the text has not grown this long (a tool runs, or the model thinks). */
export const MODEL_SPEED_QUIET_MS = 4_000;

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
  const kept = trace.samples.filter((sample) => sample.at >= at - 2 * MODEL_SPEED_WINDOW_MS);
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

// The text length at the start of the window: the newest sample at or before it, or the first one.
function windowBase(samples: readonly Sample[], windowStart: number): Sample | undefined {
  let base = samples[0];
  for (const sample of samples) {
    if (sample.at > windowStart) break;
    base = sample;
  }
  return base;
}

/** The raw rate over the rolling window ending `now`; undefined before there is enough to tell. */
export function rawTokensPerSecond(trace: ModelSpeedTrace, now: number): number | undefined {
  const latest = trace.samples.at(-1);
  if (latest === undefined || trace.firstTokenAt === undefined) return undefined;
  if (now - trace.firstTokenAt < MODEL_SPEED_MIN_SPAN_MS) return undefined;
  const base = windowBase(trace.samples, now - MODEL_SPEED_WINDOW_MS);
  if (base === undefined) return undefined;
  // The first sample carries the first token itself: it counts from the moment it arrived.
  const fromChars =
    base === trace.samples[0] && base.at > now - MODEL_SPEED_WINDOW_MS
      ? trace.baselineChars
      : base.chars;
  const spanMs = Math.max(now - base.at, MODEL_SPEED_MIN_SPAN_MS);
  return (latest.chars - fromChars) / MODEL_SPEED_CHARS_PER_TOKEN / (spanMs / 1000);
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

/** The thresholds the server named, or the defaults for an older or invalid answer. */
export function modelSpeedThresholdsOf(value: unknown): ModelSpeedThresholds {
  return isModelSpeedThresholds(value) ? value : DEFAULT_MODEL_SPEED_THRESHOLDS;
}

/** A rate as people read it: one decimal below ten, whole numbers above. */
export function formatTokensPerSecond(rate: number, locale: string): string {
  return new Intl.NumberFormat(locale, {
    maximumFractionDigits: rate < 10 ? 1 : 0,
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
