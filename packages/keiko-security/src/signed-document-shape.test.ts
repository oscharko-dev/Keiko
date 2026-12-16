import { describe, expect, it } from "vitest";

import {
  hasExactKeys,
  isCanonicalInstant,
  isCanonicalSignature,
  isRecord,
} from "./signed-document-shape.js";

const signature = `${"A".repeat(85)}Q==`;

describe("signed document shape", () => {
  it("accepts only plain objects as records", () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord([])).toBe(false);
    expect(isRecord(null)).toBe(false);
    expect(isRecord("{}")).toBe(false);
  });

  it("requires exactly the expected keys in any order", () => {
    expect(hasExactKeys({ b: 1, a: 2 }, ["a", "b"])).toBe(true);
    expect(hasExactKeys({ a: 1 }, ["a", "b"])).toBe(false);
    expect(hasExactKeys({ a: 1, b: 2, c: 3 }, ["a", "b"])).toBe(false);
    expect(hasExactKeys({}, [])).toBe(true);
  });

  it("accepts an instant only in its canonical ISO spelling", () => {
    expect(isCanonicalInstant("2026-12-13T00:00:00.000Z")).toBe(true);
    expect(isCanonicalInstant("2026-12-13T00:00:00Z")).toBe(false);
    expect(isCanonicalInstant("not a date")).toBe(false);
    expect(isCanonicalInstant(0)).toBe(false);
  });

  it("accepts one Ed25519 signature only in canonical base64", () => {
    expect(isCanonicalSignature(signature)).toBe(true);
    // Non-zero padding bits decode to the same bytes but are not the canonical spelling.
    expect(isCanonicalSignature(`${"A".repeat(85)}R==`)).toBe(false);
    expect(isCanonicalSignature(`${"A".repeat(84)}Q==`)).toBe(false);
    expect(isCanonicalSignature(undefined)).toBe(false);
  });
});
