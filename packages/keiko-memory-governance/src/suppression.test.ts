import { describe, expect, it } from "vitest";

import { evaluateMemorySuppression } from "@oscharko-dev/keiko-contracts/memory";
import { FIXED_NOW_MS, makeRecord } from "./_support.js";

describe("evaluateMemorySuppression — status branch", () => {
  it.each([
    [-1, true],
    [0, false],
  ] as const)("applies the validity start at offset %i", (offset, hidden) => {
    const record = makeRecord({ validFrom: FIXED_NOW_MS, status: "accepted" });
    const decision = evaluateMemorySuppression(record, FIXED_NOW_MS + offset, 0.3);
    expect(decision).toEqual(
      hidden ? { suppressed: true, reason: "not-yet-valid" } : { suppressed: false },
    );
  });

  it("suppresses archived with reason 'archived'", () => {
    const m = makeRecord({ status: "archived" });
    expect(evaluateMemorySuppression(m, FIXED_NOW_MS, 0.3)).toEqual({
      suppressed: true,
      reason: "archived",
    });
  });

  it("suppresses forgotten with reason 'forgotten'", () => {
    const m = makeRecord({ status: "forgotten" });
    expect(evaluateMemorySuppression(m, FIXED_NOW_MS, 0.3)).toEqual({
      suppressed: true,
      reason: "forgotten",
    });
  });

  it("suppresses conflicted with reason 'conflicted'", () => {
    const m = makeRecord({ status: "conflicted" });
    expect(evaluateMemorySuppression(m, FIXED_NOW_MS, 0.3)).toEqual({
      suppressed: true,
      reason: "conflicted",
    });
  });

  it("suppresses rejected with reason 'rejected'", () => {
    const m = makeRecord({ status: "rejected" });
    expect(evaluateMemorySuppression(m, FIXED_NOW_MS, 0.3)).toEqual({
      suppressed: true,
      reason: "rejected",
    });
  });

  it("suppresses status='expired' with reason 'expired'", () => {
    const m = makeRecord({ status: "expired" });
    expect(evaluateMemorySuppression(m, FIXED_NOW_MS, 0.3)).toEqual({
      suppressed: true,
      reason: "expired",
    });
  });

  it("does NOT suppress accepted memories with healthy confidence and no expiry", () => {
    const m = makeRecord({ status: "accepted", confidence: 0.95 });
    expect(evaluateMemorySuppression(m, FIXED_NOW_MS, 0.3)).toEqual({ suppressed: false });
  });

  it("suppresses proposed memories for retrieval", () => {
    const m = makeRecord({ status: "proposed", confidence: 0.95 });
    expect(evaluateMemorySuppression(m, FIXED_NOW_MS, 0.3)).toEqual({
      suppressed: true,
      reason: "proposed",
    });
  });

  it("does NOT suppress superseded by status alone (retrieval layer's includeSuperseded toggle decides)", () => {
    const m = makeRecord({ status: "superseded", confidence: 0.95 });
    expect(evaluateMemorySuppression(m, FIXED_NOW_MS, 0.3)?.suppressed).toBe(false);
  });
});

describe("evaluateMemorySuppression — validity branch", () => {
  it("suppresses accepted memory whose validUntil <= nowMs", () => {
    const m = makeRecord({
      status: "accepted",
      confidence: 0.95,
      validFrom: 1_000,
      validUntil: FIXED_NOW_MS - 1,
    });
    expect(evaluateMemorySuppression(m, FIXED_NOW_MS, 0.3)).toEqual({
      suppressed: true,
      reason: "expired",
    });
  });

  it("suppresses at the exact boundary validUntil == nowMs (inclusive)", () => {
    const m = makeRecord({
      status: "accepted",
      confidence: 0.95,
      validFrom: 1_000,
      validUntil: FIXED_NOW_MS,
    });
    expect(evaluateMemorySuppression(m, FIXED_NOW_MS, 0.3)).toEqual({
      suppressed: true,
      reason: "expired",
    });
  });

  it("does NOT suppress when validUntil > nowMs", () => {
    const m = makeRecord({
      status: "accepted",
      confidence: 0.95,
      validFrom: 1_000,
      validUntil: FIXED_NOW_MS + 1,
    });
    expect(evaluateMemorySuppression(m, FIXED_NOW_MS, 0.3)?.suppressed).toBe(false);
  });

  it("does NOT apply the validity check when validUntil is undefined", () => {
    const m = makeRecord({ status: "accepted", confidence: 0.95 });
    expect(evaluateMemorySuppression(m, FIXED_NOW_MS, 0.3)?.suppressed).toBe(false);
  });
});

describe("evaluateMemorySuppression — confidence branch", () => {
  it("suppresses with threshold 0.3 when confidence <= 0.3", () => {
    const m = makeRecord({ status: "accepted", confidence: 0.2 });
    expect(evaluateMemorySuppression(m, FIXED_NOW_MS, 0.3)).toEqual({
      suppressed: true,
      reason: "stale-low-confidence",
    });
  });

  it("suppresses at the exact threshold (confidence == threshold)", () => {
    const m = makeRecord({ status: "accepted", confidence: 0.3 });
    expect(evaluateMemorySuppression(m, FIXED_NOW_MS, 0.3)?.suppressed).toBe(true);
  });

  it("does NOT suppress when confidence > threshold", () => {
    const m = makeRecord({ status: "accepted", confidence: 0.31 });
    expect(evaluateMemorySuppression(m, FIXED_NOW_MS, 0.3)?.suppressed).toBe(false);
  });

  it("honours an explicit staleConfidenceThreshold option", () => {
    const m = makeRecord({ status: "accepted", confidence: 0.5 });
    expect(evaluateMemorySuppression(m, FIXED_NOW_MS, 0.6)?.suppressed).toBe(true);
    expect(evaluateMemorySuppression(m, FIXED_NOW_MS, 0.4)?.suppressed).toBe(false);
  });

  it.each([Number.NaN, -0.01, 1.01])("rejects an invalid threshold %s", (threshold) => {
    expect(evaluateMemorySuppression(makeRecord(), FIXED_NOW_MS, threshold)).toBeUndefined();
  });
});

describe("evaluateMemorySuppression — precedence", () => {
  it("status takes precedence over validity (archived AND expired returns 'archived')", () => {
    const m = makeRecord({
      status: "archived",
      confidence: 0.05,
      validFrom: 1_000,
      validUntil: FIXED_NOW_MS - 1,
    });
    expect(evaluateMemorySuppression(m, FIXED_NOW_MS, 0.3)).toEqual({
      suppressed: true,
      reason: "archived",
    });
  });

  it("validity takes precedence over confidence (expired + low-conf returns 'expired')", () => {
    const m = makeRecord({
      status: "accepted",
      confidence: 0.05,
      validFrom: 1_000,
      validUntil: FIXED_NOW_MS - 1,
    });
    expect(evaluateMemorySuppression(m, FIXED_NOW_MS, 0.3)?.reason).toBe("expired");
  });
});

describe("evaluateMemorySuppression — healthy memory", () => {
  it("does NOT suppress a healthy accepted memory with high confidence and no expiry", () => {
    const m = makeRecord({ status: "accepted", confidence: 0.95 });
    expect(evaluateMemorySuppression(m, FIXED_NOW_MS, 0.3)).toEqual({ suppressed: false });
  });
});
