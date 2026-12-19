import { describe, expect, it } from "vitest";

import {
  LINEAR_RATIO_MAX,
  measureScaling,
  scalingRatio,
} from "../../../tests/support/property-testing.js";
import { classifyEgressSensitivity } from "./egress-sensitivity.js";
import { classifySensitivity } from "./policy.js";

// The egress boundary keeps the language-independent contact shapes that memory capture no longer
// uses (#4205 decision 34): text with an address or a telephone number never reaches an embedding
// provider outside the tenant.
describe("classifyEgressSensitivity", () => {
  it("returns public for plain text", () => {
    expect(classifyEgressSensitivity("I prefer two-space indentation")).toBe("public");
  });

  it("reads a telephone number separated by no-break spaces as one", () => {
    expect(classifyEgressSensitivity("call +49\u00a0151\u00a01234567 later")).toBe("confidential");
  });

  it("returns confidential for an email address, which capture itself keeps public", () => {
    expect(classifyEgressSensitivity("contact alice@example.com for review")).toBe("confidential");
    expect(classifySensitivity("contact alice@example.com for review")).toBe("public");
  });

  it("takes an address only where its local part starts at a word boundary", () => {
    expect(classifyEgressSensitivity("write to a-b@example.com")).toBe("confidential");
    expect(classifyEgressSensitivity("write to .x@example.com")).toBe("confidential");
    expect(classifyEgressSensitivity("an @example.com handle")).toBe("public");
    expect(classifyEgressSensitivity("a stray -@example.com")).toBe("public");
    expect(classifyEgressSensitivity("alice@example")).toBe("public");
  });

  // "1.1.1." and "z.B.z.B." once cost quadratic time: the address pattern read the rest of the
  // text from every position before it found no "@".
  it.each(["1.", "z.B.", "a.", "x.x@"])(
    "classifies a long run of %j in linear time",
    { timeout: 60_000 },
    (piece) => {
      const scaling = measureScaling({
        build: (size) => piece.repeat(Math.ceil(size / piece.length)),
        run: (text) => classifyEgressSensitivity(text),
        size: 1_000,
        maximumSize: 1_000,
      });
      expect(scaling.measurable, JSON.stringify(scaling)).toBe(true);
      expect(scalingRatio(scaling), JSON.stringify(scaling)).toBeLessThan(LINEAR_RATIO_MAX);
    },
  );

  it("returns confidential for a telephone-shaped number, which capture itself keeps public", () => {
    expect(classifyEgressSensitivity("call +1-555-123-4567")).toBe("confidential");
    expect(classifySensitivity("call 12.34.5678")).toBe("public");
    expect(classifyEgressSensitivity("call 12.34.5678")).toBe("confidential");
  });

  it("keeps the secret floor's identifiers confidential", () => {
    expect(classifyEgressSensitivity("Meine IBAN ist DE89 3704 0044 0532 0130 00")).toBe(
      "confidential",
    );
  });

  // Decision 33: no word of any language decides egress either.
  it("reads no marker word", () => {
    expect(classifyEgressSensitivity("this note is confidential: ship before Q3")).toBe("public");
    expect(classifyEgressSensitivity("vertraulich: Release erst morgen")).toBe("public");
  });

  // #4206 audit: a calendar date had the shape of a local telephone number.
  it("reads a calendar date as a date, not as a telephone number", () => {
    expect(classifyEgressSensitivity("Ich arbeite bei Acme bis 31.12.2027.")).toBe("public");
    expect(classifyEgressSensitivity("seit 01.03.2024 bei Acme")).toBe("public");
    expect(classifyEgressSensitivity("I started on 2026-11-07.")).toBe("public");
    expect(classifyEgressSensitivity("from 1/2/2026 on")).toBe("public");
    expect(classifyEgressSensitivity("bis 31.12.2027, Tel 030 1234 5678")).toBe("confidential");
  });

  // A dotted telephone number has date-shaped groups; only a standalone date may be blanked.
  it("keeps a dotted telephone number confidential", () => {
    expect(classifyEgressSensitivity("Meine Nummer ist 01.23.45.67.89")).toBe("confidential");
    expect(classifyEgressSensitivity("Durchwahl 030.12.05.2020")).toBe("confidential");
  });

  // #4206 audit: blanking every date-shaped token removed the tail of a telephone number whose
  // subscriber part looks like a date.
  it("keeps a telephone number with a date-shaped tail confidential", () => {
    expect(classifyEgressSensitivity("Tel 0171 12.12.12")).toBe("confidential");
    expect(classifyEgressSensitivity("Ruf 089 10.11.12 an")).toBe("confidential");
    expect(classifyEgressSensitivity("Meine Nummer ist +49 30 12.05.2020")).toBe("confidential");
    expect(classifyEgressSensitivity("Ab 31.12.2027 030 1234 5678")).toBe("confidential");
  });

  it("keeps a date next to an ordinary number or another date public", () => {
    expect(classifyEgressSensitivity("Termin am 12.05.2026 10 Uhr")).toBe("public");
    expect(classifyEgressSensitivity("Projekt vom 01.01.2026 - 31.12.2027")).toBe("public");
    expect(classifyEgressSensitivity("Urlaub 01.03. - 31.03.2026")).toBe("public");
    expect(classifyEgressSensitivity("Kurs 09.30 12.03.2026")).toBe("public");
  });

  it("never demotes below the default", () => {
    expect(classifyEgressSensitivity("I prefer dark mode", "confidential")).toBe("confidential");
  });
});
