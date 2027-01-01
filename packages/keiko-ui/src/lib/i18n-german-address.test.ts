import { describe, expect, it } from "vitest";
import { DE_MESSAGES } from "./i18n-messages.de";
import { OPTIONAL_WIDGET_DE_MESSAGES } from "./i18n-messages.optional.de";

// Sentence-initial pronouns can refer to a preceding noun, e.g. "Die Datei. Sie fehlt."
const formalAddress = /[^.!?—\s]\s+(?:Sie|Ihr[emnrs]*)\b|\bIhnen\b|^Ihr[emnrs]*\b/u;

describe("German address in the shared interface catalogs", () => {
  it.each(["Starten Sie Keiko neu.", "Ihre Antwort", "Keiko hilft Ihnen."])(
    "recognizes formal address in %s",
    (phrase) => {
      expect(phrase).toMatch(formalAddress);
    },
  );

  it("allows pronouns referring to things", () => {
    expect("Die Datei fehlt. Sie wurde gelöscht.").not.toMatch(formalAddress);
    expect("Die Seite fehlt. Ihre Adresse ist frei.").not.toMatch(formalAddress);
  });

  it.each([
    ["core", DE_MESSAGES],
    ["optional", OPTIONAL_WIDGET_DE_MESSAGES],
  ] as const)("uses du consistently in the %s messages", (_name, messages) => {
    const mixed = Object.entries(messages)
      .filter(([, message]) => formalAddress.test(message))
      .map(([key]) => key);
    expect(mixed).toEqual([]);
  });
});
