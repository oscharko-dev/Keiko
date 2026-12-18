import { describe, expect, it } from "vitest";

import {
  LINEAR_RATIO_MAX,
  measureScaling,
  scalingRatio,
} from "../../../tests/support/property-testing.js";
import { applyPolicy, classifySensitivity } from "./policy.js";

describe("classifySensitivity", () => {
  it("returns public for plain preferences", () => {
    expect(classifySensitivity("I prefer two-space indentation")).toBe("public");
  });

  // "1.1.1." and "z.B.z.B." once cost quadratic time in an address pattern that is gone (#4205
  // decision 34); the secret floor's identifier scan must stay linear on the same runs.
  it.each(["1.", "z.B.", "a.", "x.x@"])(
    "classifies a long run of %j in linear time",
    { timeout: 60_000 },
    (piece) => {
      const scaling = measureScaling({
        build: (size) => piece.repeat(Math.ceil(size / piece.length)),
        run: (text) => classifySensitivity(text),
        size: 1_000,
        maximumSize: 1_000,
      });
      expect(scaling.measurable, JSON.stringify(scaling)).toBe(true);
      expect(scalingRatio(scaling), JSON.stringify(scaling)).toBeLessThan(LINEAR_RATIO_MAX);
    },
  );

  it("returns confidential for German IBAN, Steuer-ID, and phone shapes", () => {
    expect(classifySensitivity("Meine IBAN ist DE89 3704 0044 0532 0130 00")).toBe("confidential");
    expect(classifySensitivity("Steuer-ID: 12 345 678 901")).toBe("confidential");
    expect(classifySensitivity("Ruf mich unter +49 30 1234567 an")).toBe("confidential");
    expect(classifySensitivity("Lokale Nummer 030-1234567 ist privat")).toBe("confidential");
  });

  // #4206 audit: with no review step left a confidential body is refused, and a calendar date had
  // the shape of a local telephone number, so a fact with an end date was never learned. Capture
  // keeps only the secret floor's German telephone shape (looksLikeEuDePii); it must not read a date
  // as one either.
  it("reads a calendar date as a date, not as a telephone number", () => {
    expect(classifySensitivity("Ich arbeite bei Acme bis 31.12.2027.")).toBe("public");
    expect(classifySensitivity("seit 01.03.2024 bei Acme")).toBe("public");
    expect(classifySensitivity("I started on 2026-11-07.")).toBe("public");
    expect(classifySensitivity("from 1/2/2026 on")).toBe("public");
    expect(classifySensitivity("bis 31.12.2027, Tel 030 1234 5678")).toBe("confidential");
    expect(classifySensitivity("Ruf mich am 31.12.2027 unter +49 30 1234567 an")).toBe(
      "confidential",
    );
  });

  it("keeps a date next to an ordinary number or another date public", () => {
    expect(classifySensitivity("Termin am 12.05.2026 10 Uhr")).toBe("public");
    expect(classifySensitivity("Raum 3 12.05.2026")).toBe("public");
    expect(classifySensitivity("Projekt vom 01.01.2026 - 31.12.2027")).toBe("public");
    // A short date opening a range, or a time, is no dialling prefix.
    expect(classifySensitivity("Urlaub 01.03. - 31.03.2026")).toBe("public");
    expect(classifySensitivity("Kurs 09.30 12.03.2026")).toBe("public");
    expect(classifySensitivity("Sitzung am 05. 12.03.2026")).toBe("public");
  });

  it("keeps false-positive-near German number examples public", () => {
    expect(classifySensitivity("Wir haben 12345678901 Testfälle im synthetischen Benchmark")).toBe(
      "public",
    );
    expect(classifySensitivity("Ticket 030-123 bleibt offen")).toBe("public");
    expect(classifySensitivity("DE89 ist nur ein kurzer Länderpräfix-Hinweis")).toBe("public");
  });

  it("honors a defaultSensitivity override for benign text", () => {
    expect(classifySensitivity("I prefer dark mode", "confidential")).toBe("confidential");
  });

  it("never promotes the default upward — a secret-floor identifier always wins", () => {
    expect(classifySensitivity("Meine IBAN ist DE89 3704 0044 0532 0130 00", "public")).toBe(
      "confidential",
    );
  });

  // Owner decisions 33 and 34 (#4205, 2026-12-17): marker words, email addresses and phone shapes
  // are no content filter of memory any more; only the secret floor's identifiers are.
  it("keeps marker words, email addresses and plain phone shapes public", () => {
    expect(classifySensitivity("this note is confidential: ship before Q3")).toBe("public");
    expect(classifySensitivity("internal only: switch to graviton instances")).toBe("public");
    expect(classifySensitivity("vertraulich: Release erst morgen")).toBe("public");
    expect(classifySensitivity("nicht speichern: nur temporär merken")).toBe("public");
    expect(classifySensitivity("contact alice@example.com for review")).toBe("public");
    expect(classifySensitivity("call 12.34.5678")).toBe("public");
  });
});

describe("applyPolicy", () => {
  it("public body flows through without approval", () => {
    const decision = applyPolicy("I prefer two-space indentation");
    expect(decision.sensitivity).toBe("public");
    expect(decision.requiresApproval).toBe(false);
  });

  it("confidential body requires approval", () => {
    const decision = applyPolicy("Meine IBAN ist DE89 3704 0044 0532 0130 00");
    expect(decision.sensitivity).toBe("confidential");
    expect(decision.requiresApproval).toBe(true);
  });

  it("override forcing default to confidential flips approval on benign text", () => {
    const decision = applyPolicy("I prefer dark mode", { defaultSensitivity: "confidential" });
    expect(decision.sensitivity).toBe("confidential");
    expect(decision.requiresApproval).toBe(true);
  });

  it("rejects an explicit restricted default — restricted is unrepresentable from text", () => {
    expect(() => {
      applyPolicy("anything", { defaultSensitivity: "restricted" });
    }).toThrow(/restricted/);
  });
});
