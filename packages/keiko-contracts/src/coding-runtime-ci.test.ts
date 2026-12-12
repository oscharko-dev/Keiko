import { describe, expect, it } from "vitest";
import { isCodingRuntimeCiResult } from "./coding-runtime-ci.js";
import { GIT_DELIVERY_MAX_RETRY_AFTER_MS } from "./git-delivery-observation.js";

const backoff = (retryAfterMs: unknown): unknown => ({
  status: "unavailable",
  reason: "poll-backoff",
  retryAfterMs,
});

describe("isCodingRuntimeCiResult back-off", () => {
  it("accepts every wait up to the CI observation's own rate-limit bound", () => {
    for (const wait of [0, 30_001, 45 * 60_000, GIT_DELIVERY_MAX_RETRY_AFTER_MS])
      expect(isCodingRuntimeCiResult(backoff(wait))).toBe(true);
  });

  it("refuses a wait past that bound, a negative or fractional wait and a missing one", () => {
    for (const wait of [GIT_DELIVERY_MAX_RETRY_AFTER_MS + 1, -1, 1.5, Number.NaN, "60", undefined])
      expect(isCodingRuntimeCiResult(backoff(wait))).toBe(false);
  });
});
