// Owner decision 2026-12-12: the model speed indicator's arithmetic. Rates are estimated from the
// text shown, eased so the pill never jumps, and a level changes only once a rate is clearly past
// a threshold, so a stream hovering at a boundary never flickers.
import { describe, expect, it } from "vitest";
import {
  DEFAULT_MODEL_SPEED_THRESHOLDS,
  MODEL_SPEED_CHARS_PER_TOKEN,
  formatFirstTokenTime,
  formatTokensPerSecond,
  formatWaitDuration,
  modelSpeedLevel,
  observeModelText,
  rawTokensPerSecond,
  startModelSpeedTrace,
  tickModelSpeed,
  timeToFirstTokenMs,
  type ModelSpeedTrace,
} from "./model-speed";
import { modelSpeedThresholdsOf } from "../app/components/desktop/model-speed/ModelSpeedThresholdsContext";

// A stream that shows `tokensPerSecond` worth of text every 250 ms from `from` to `to`.
function stream(
  trace: ModelSpeedTrace,
  tokensPerSecond: number,
  from: number,
  to: number,
  startChars = 0,
): ModelSpeedTrace {
  let current = trace;
  for (let at = from; at <= to; at += 250) {
    const chars =
      startChars + ((at - from + 250) / 1000) * tokensPerSecond * MODEL_SPEED_CHARS_PER_TOKEN;
    current = observeModelText(current, chars, at);
  }
  return current;
}

describe("model speed trace", () => {
  it("measures the time to the first token from the request", () => {
    const trace = observeModelText(startModelSpeedTrace(1_000), 4, 5_200);
    expect(timeToFirstTokenMs(trace)).toBe(4_200);
    expect(timeToFirstTokenMs(startModelSpeedTrace(0))).toBeUndefined();
  });

  it("ignores lengths that do not grow and non-finite input", () => {
    const first = observeModelText(startModelSpeedTrace(0), 40, 100);
    expect(observeModelText(first, 40, 200)).toBe(first);
    expect(observeModelText(first, 10, 300)).toBe(first);
    expect(observeModelText(first, Number.NaN, 400)).toBe(first);
    expect(observeModelText(startModelSpeedTrace(0), 0, 100).firstTokenAt).toBeUndefined();
  });

  it("names no rate in the first second after the first token", () => {
    const trace = observeModelText(startModelSpeedTrace(0), 400, 1_000);
    expect(rawTokensPerSecond(trace, 1_500)).toBeUndefined();
    expect(rawTokensPerSecond(startModelSpeedTrace(0), 5_000)).toBeUndefined();
  });

  it("measures a steady stream close to its real rate", () => {
    const trace = stream(startModelSpeedTrace(0), 30, 2_000, 10_000);
    expect(rawTokensPerSecond(trace, 10_000)).toBeGreaterThan(27);
    expect(rawTokensPerSecond(trace, 10_000)).toBeLessThan(33);
  });

  it("falls towards zero while the stream stalls", () => {
    const trace = stream(startModelSpeedTrace(0), 30, 0, 6_000);
    expect(rawTokensPerSecond(trace, 20_000)).toBe(0);
  });

  it("eases a sudden change instead of jumping to it", () => {
    let trace = stream(startModelSpeedTrace(0), 40, 0, 8_000);
    trace = tickModelSpeed(trace, 8_000);
    const before = trace.smoothedTokensPerSecond ?? 0;
    trace = tickModelSpeed(
      stream(trace, 2, 8_250, 14_000, trace.samples.at(-1)?.chars ?? 0),
      14_000,
    );
    const after = trace.smoothedTokensPerSecond ?? 0;
    expect(after).toBeLessThan(before);
    expect(after).toBeGreaterThan(2);
  });

  it("counts from a baseline of text already shown", () => {
    const trace = stream(startModelSpeedTrace(0, 8_000), 3, 0, 6_000, 8_000);
    expect(trace.firstTokenAt).toBe(0);
    expect(rawTokensPerSecond(trace, 6_000)).toBeLessThan(4);
    expect(observeModelText(startModelSpeedTrace(0, 100), 100, 50).firstTokenAt).toBeUndefined();
  });

  it("does not count text from before a long pause again when the answer resumes", () => {
    let trace = observeModelText(startModelSpeedTrace(0), 4_000, 1_000);
    trace = observeModelText(trace, 4_004, 12_000);
    expect(trace.firstTokenAt).toBe(1_000);
    // One token arrived after an eleven-second pause: a slow rate, not thousands per second.
    expect(rawTokensPerSecond(trace, 13_000)).toBeLessThan(2);
  });

  it("holds the shown rate still while the text pauses", () => {
    let trace = stream(startModelSpeedTrace(0), 30, 0, 6_000);
    trace = tickModelSpeed(trace, 6_000);
    const shown = trace.smoothedTokensPerSecond;
    expect(tickModelSpeed(trace, 9_000)).toBe(trace);
    expect(tickModelSpeed(trace, 9_000).smoothedTokensPerSecond).toBe(shown);
  });

  it("leaves a trace without a rate unchanged on a tick", () => {
    const trace = startModelSpeedTrace(0);
    expect(tickModelSpeed(trace, 5_000)).toBe(trace);
  });
});

describe("modelSpeedLevel", () => {
  const thresholds = DEFAULT_MODEL_SPEED_THRESHOLDS;

  it("reads the default thresholds as green from 20, red below 5", () => {
    expect(modelSpeedLevel(20, thresholds)).toBe("fast");
    expect(modelSpeedLevel(19.9, thresholds)).toBe("moderate");
    expect(modelSpeedLevel(5, thresholds)).toBe("moderate");
    expect(modelSpeedLevel(4.9, thresholds)).toBe("slow");
  });

  it("keeps a shown level until the rate is clearly past the threshold", () => {
    expect(modelSpeedLevel(19, thresholds, "fast")).toBe("fast");
    expect(modelSpeedLevel(18, thresholds, "fast")).toBe("moderate");
    expect(modelSpeedLevel(21, thresholds, "moderate")).toBe("moderate");
    expect(modelSpeedLevel(22.5, thresholds, "moderate")).toBe("fast");
    expect(modelSpeedLevel(5.2, thresholds, "slow")).toBe("slow");
    expect(modelSpeedLevel(5.6, thresholds, "slow")).toBe("moderate");
    expect(modelSpeedLevel(4.8, thresholds, "moderate")).toBe("moderate");
    expect(modelSpeedLevel(4.4, thresholds, "moderate")).toBe("slow");
  });

  it("does not blink for a rate hovering around a threshold", () => {
    let level = modelSpeedLevel(20.5, thresholds);
    const seen = new Set([level]);
    for (const rate of [19.4, 20.6, 19.2, 20.9, 19.5, 20.1]) {
      level = modelSpeedLevel(rate, thresholds, level);
      seen.add(level);
    }
    expect([...seen]).toEqual(["fast"]);
  });

  it("uses the configured thresholds and falls back for invalid ones", () => {
    const custom = { fastTokensPerSecond: 50, slowTokensPerSecond: 10 };
    expect(modelSpeedThresholdsOf(custom)).toEqual(custom);
    expect(modelSpeedLevel(30, custom)).toBe("moderate");
    expect(modelSpeedThresholdsOf(undefined)).toEqual(thresholds);
    expect(modelSpeedThresholdsOf({ fastTokensPerSecond: 5, slowTokensPerSecond: 20 })).toEqual(
      thresholds,
    );
  });
});

describe("model speed formatting", () => {
  it("formats rates per locale with one decimal below ten", () => {
    expect(formatTokensPerSecond(4.25, "en")).toBe("4.3");
    expect(formatTokensPerSecond(4.25, "de")).toBe("4,3");
    expect(formatTokensPerSecond(42.6, "en")).toBe("43");
  });

  it("formats waits as a calm clock", () => {
    expect(formatWaitDuration(-5)).toBe("0 s");
    expect(formatWaitDuration(42_900)).toBe("42 s");
    expect(formatWaitDuration(185_000)).toBe("3:05");
    expect(formatWaitDuration(3_725_000)).toBe("1:02:05");
  });

  it("formats the first token time", () => {
    expect(formatFirstTokenTime(4_230, "en")).toBe("4.2 s");
    expect(formatFirstTokenTime(4_230, "de")).toBe("4,2 s");
    expect(formatFirstTokenTime(125_000, "en")).toBe("2:05");
  });
});
