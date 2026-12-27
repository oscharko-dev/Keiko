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

  it("names no rate before two observed lengths after the first output lie two seconds apart", () => {
    let trace = observeModelText(startModelSpeedTrace(0), 400, 1_000);
    expect(rawTokensPerSecond(trace, 5_000)).toBeUndefined();
    trace = observeModelText(trace, 440, 1_500);
    trace = observeModelText(trace, 580, 3_400);
    expect(rawTokensPerSecond(trace, 5_000)).toBeUndefined();
    trace = observeModelText(trace, 600, 3_500);
    expect(rawTokensPerSecond(trace, 3_500)).toBe(20);
    expect(rawTokensPerSecond(startModelSpeedTrace(0), 5_000)).toBeUndefined();
  });

  it("measures a steady stream at its real rate", () => {
    const trace = stream(startModelSpeedTrace(0), 30, 2_000, 10_000);
    expect(rawTokensPerSecond(trace, 10_000)).toBeCloseTo(30, 6);
  });

  // Audit 2026-12-18: the rate ran to the clock while the newest text arrived up to half a second
  // earlier, so the gauge read 2.4 for a provider at 3 tok/s, 18 for one at exactly 20.
  it("reads the real rate from the first reading on, whenever the clock ticks", () => {
    for (const tokensPerSecond of [3, 10, 20, 40]) {
      // Text arrives every 500 ms, the clock ticks out of phase with it.
      let trace = startModelSpeedTrace(0);
      for (let at = 1_030; at <= 4_030; at += 500) {
        trace = observeModelText(trace, ((at - 1_030) / 1000 + 0.5) * tokensPerSecond * 4, at);
      }
      expect(rawTokensPerSecond(trace, 4_990)).toBeCloseTo(tokensPerSecond, 6);
    }
  });

  // Audit 2026-12-18, measured in the real Chat against a provider streaming 40 characters a
  // second: the first output is written at once (10 at 1,575 ms), every later count a slice behind
  // its text on the 500 ms interval. Measured from the first output, the gauge read 7.5, not 10.
  it("does not measure from the first output, which arrives out of step with later counts", () => {
    const frames: readonly (readonly [number, number])[] = [
      [1_575, 10],
      [2_077, 28],
      [2_577, 40],
      [3_080, 60],
      [3_578, 80],
      [4_077, 100],
      [4_578, 120],
      [5_077, 140],
      [5_577, 160],
      [6_078, 180],
      [6_578, 200],
      [7_080, 220],
      [7_579, 240],
      [8_080, 260],
    ];
    let trace = startModelSpeedTrace(0);
    const readings: number[] = [];
    for (const [at, chars] of frames) {
      trace = observeModelText(trace, chars, at);
      const rate = rawTokensPerSecond(trace, at);
      if (rate !== undefined) readings.push(rate);
    }
    // The first reading is within a tenth of the truth, every reading once the window is full exact.
    expect(readings[0]).toBeGreaterThanOrEqual(9);
    expect(readings.at(-1)).toBeCloseTo(10, 1);
    for (const rate of readings) expect(rate).toBeLessThanOrEqual(10.01);
  });

  // Supersedes the pin "falls towards zero while the stream stalls" (audit 2026-12-18): a pause is
  // no slow model, so the rate no longer sinks with the clock; `tickModelSpeed` holds the shown rate
  // still during a pause ("holds the shown rate still while the text pauses" below).
  it("never lowers the rate while the stream pauses or after it ended", () => {
    const trace = stream(startModelSpeedTrace(0), 30, 0, 6_000);
    expect(rawTokensPerSecond(trace, 20_000)).toBeCloseTo(30, 6);
    expect(rawTokensPerSecond(trace, 5_000)).toBeUndefined();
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

  it("measures afresh after a pause instead of spreading the text over it", () => {
    let trace = stream(startModelSpeedTrace(0), 30, 0, 3_000);
    // A tool call: six seconds without text, then the model streams 10 tok/s.
    trace = stream(trace, 10, 9_000, 12_000, trace.samples.at(-1)?.chars ?? 0);
    expect(rawTokensPerSecond(trace, 12_000)).toBeCloseTo(10, 6);
  });

  it("counts from a baseline of text already shown", () => {
    const trace = stream(startModelSpeedTrace(0, 8_000), 3, 0, 6_000, 8_000);
    expect(trace.firstTokenAt).toBe(0);
    expect(rawTokensPerSecond(trace, 6_000)).toBeCloseTo(3, 6);
    expect(observeModelText(startModelSpeedTrace(0, 100), 100, 50).firstTokenAt).toBeUndefined();
  });

  it("does not count text from before a long pause again when the answer resumes", () => {
    let trace = observeModelText(startModelSpeedTrace(0), 4_000, 1_000);
    trace = observeModelText(trace, 4_004, 12_000);
    expect(trace.firstTokenAt).toBe(1_000);
    // One token arrived after an eleven-second pause: no rate yet, never thousands per second.
    expect(rawTokensPerSecond(trace, 13_000)).toBeUndefined();
    trace = observeModelText(trace, 4_014, 12_500);
    trace = observeModelText(trace, 4_054, 14_500);
    expect(rawTokensPerSecond(trace, 14_500)).toBeCloseTo(5, 6);
  });

  // FU-1218-13.4: the first count after a pause is written at once, later ones a slice behind.
  it("does not measure from the first count after a pause, as little as from the first output", () => {
    let trace = stream(startModelSpeedTrace(0), 10, 0, 6_000);
    const before = trace.samples.at(-1)?.chars ?? 0;
    // 40 characters a second resume at 9,000 ms; the count at 9,500 misses the last slice.
    const resumed: readonly (readonly [number, number])[] = [
      [9_000, 10],
      [9_500, 20],
      [10_000, 40],
      [10_500, 60],
      [11_000, 80],
      [11_500, 100],
      [12_000, 120],
    ];
    const readings: number[] = [];
    for (const [at, chars] of resumed) {
      trace = observeModelText(trace, before + chars, at);
      const rate = rawTokensPerSecond(trace, at);
      if (rate !== undefined) readings.push(rate);
    }
    expect(readings.length).toBeGreaterThan(0);
    for (const rate of readings) expect(rate).toBeCloseTo(10, 6);
  });

  // Field report 2026-12-21 (1.7.2): the Coding Workbench shows its text in slices, one per read
  // of the runtime's history, which takes seconds in a large session. Every slice read as a pause,
  // so the gauge said "no answer measured yet" while the model visibly streamed.
  it("measures a producer that shows text in slices longer than the freeze", () => {
    for (const sliceMs of [2_100, 2_500, 3_000, 4_000, 6_000, 11_000, 25_000]) {
      let trace = startModelSpeedTrace(0);
      for (let at = 1_000; at <= 1_000 + 6 * sliceMs; at += sliceMs) {
        trace = observeModelText(trace, ((at - 1_000) / 1000) * 20 * 4 + 40, at);
      }
      const latest = trace.samples.at(-1)?.at ?? 0;
      expect(rawTokensPerSecond(trace, latest)).toBeCloseTo(20, 6);
      expect(tickModelSpeed(trace, latest).smoothedTokensPerSecond).toBeCloseTo(20, 6);
    }
  });

  it("keeps measuring slices after one close pair of updates", () => {
    // The close pair comes late, so it is still in the trace when the rate is read.
    let trace = startModelSpeedTrace(0);
    for (const at of [1_000, 4_000, 7_000, 7_030, 10_030, 13_030]) {
      trace = observeModelText(trace, at / 25, at);
    }
    expect(rawTokensPerSecond(trace, 13_030)).toBeCloseTo(10, 6);
  });

  it("still measures afresh after a pause between slices", () => {
    let trace = startModelSpeedTrace(0);
    for (let at = 1_000; at <= 5_000; at += 1_000) {
      trace = observeModelText(trace, ((at - 1_000) / 1000) * 30 * 4 + 40, at);
    }
    // Seven seconds of silence, still inside the retention window, then 5 tok/s in the same slices.
    // The first count after the pause is no base, so the span starts with the second one.
    const resumedAt = 12_000;
    const before = trace.samples.at(-1)?.chars ?? 0;
    for (let at = resumedAt; at <= resumedAt + 3_000; at += 1_000) {
      trace = observeModelText(trace, before + 4 + ((at - resumedAt) / 1000) * 5 * 4, at);
    }
    expect(rawTokensPerSecond(trace, resumedAt + 3_000)).toBeCloseTo(5, 6);
  });

  it("takes a gap for a pause only beyond three times the usual interval", () => {
    let steady = startModelSpeedTrace(0);
    for (let at = 1_000; at <= 10_000; at += 3_000) {
      steady = observeModelText(steady, ((at - 1_000) / 1000) * 20 * 4 + 40, at);
    }
    const chars = steady.samples.at(-1)?.chars ?? 0;
    // Nine seconds between three-second slices is still a late slice, anything longer is a pause.
    const late = observeModelText(steady, chars + 9 * 20 * 4, 19_000);
    expect(rawTokensPerSecond(late, 19_000)).toBeCloseTo(20, 6);
    const paused = observeModelText(steady, chars + 9 * 20 * 4, 19_001);
    expect(rawTokensPerSecond(paused, 19_001)).toBeUndefined();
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
    expect(modelSpeedLevel(19.2, thresholds, "fast")).toBe("fast");
    expect(modelSpeedLevel(18.9, thresholds, "fast")).toBe("moderate");
    expect(modelSpeedLevel(20.9, thresholds, "moderate")).toBe("moderate");
    expect(modelSpeedLevel(21, thresholds, "moderate")).toBe("fast");
    expect(modelSpeedLevel(5.2, thresholds, "slow")).toBe("slow");
    expect(modelSpeedLevel(5.3, thresholds, "slow")).toBe("moderate");
    expect(modelSpeedLevel(4.8, thresholds, "moderate")).toBe("moderate");
    expect(modelSpeedLevel(4.7, thresholds, "moderate")).toBe("slow");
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
