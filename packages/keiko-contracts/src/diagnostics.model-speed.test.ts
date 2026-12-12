import { describe, expect, it } from "vitest";
import {
  DEFAULT_MODEL_SPEED_THRESHOLDS,
  isModelSpeedThresholds,
  MODEL_SPEED_THRESHOLD_MAX_TOKENS_PER_SECOND,
  modelSpeedThresholdsFrom,
} from "./diagnostics.js";

describe("model speed thresholds", () => {
  it("defaults to green from 20 and red below 5 tokens per second", () => {
    expect(DEFAULT_MODEL_SPEED_THRESHOLDS).toEqual({
      fastTokensPerSecond: 20,
      slowTokensPerSecond: 5,
    });
    expect(modelSpeedThresholdsFrom(undefined, undefined)).toEqual({
      thresholds: DEFAULT_MODEL_SPEED_THRESHOLDS,
      source: "default",
    });
  });

  it("accepts one configured bound beside the other's default", () => {
    expect(modelSpeedThresholdsFrom("30", undefined)).toEqual({
      thresholds: { fastTokensPerSecond: 30, slowTokensPerSecond: 5 },
      source: "configured",
    });
    expect(modelSpeedThresholdsFrom(undefined, "2")).toEqual({
      thresholds: { fastTokensPerSecond: 20, slowTokensPerSecond: 2 },
      source: "configured",
    });
  });

  it.each([
    ["", "5"],
    ["abc", "5"],
    ["-1", "5"],
    ["Infinity", "5"],
    [String(MODEL_SPEED_THRESHOLD_MAX_TOKENS_PER_SECOND + 1), "5"],
    ["10", "10"],
    ["4", undefined],
    ["0x20", "5"],
    ["2e1", "5"],
  ])("falls back to the defaults for fast %j and slow %j", (fast, slow) => {
    expect(modelSpeedThresholdsFrom(fast, slow)).toEqual({
      thresholds: DEFAULT_MODEL_SPEED_THRESHOLDS,
      source: "invalid",
    });
  });

  it("admits exactly two positive speeds with the slow one below the fast one", () => {
    expect(isModelSpeedThresholds({ fastTokensPerSecond: 20, slowTokensPerSecond: 5 })).toBe(true);
    for (const value of [
      null,
      [],
      "20",
      { fastTokensPerSecond: 20 },
      { fastTokensPerSecond: 20, slowTokensPerSecond: 5, extra: 1 },
      { fastTokensPerSecond: 5, slowTokensPerSecond: 20 },
      { fastTokensPerSecond: Number.NaN, slowTokensPerSecond: 5 },
    ])
      expect(isModelSpeedThresholds(value)).toBe(false);
  });
});
