import { describe, expect, it } from "vitest";

import { admitProposedFact, type FactAdmission, type FactDropReason } from "./fact-admission.js";

function admit(text: string, evidence: string, body = evidence, about = "self"): FactAdmission {
  return admitProposedFact({ body, evidence, about }, text);
}

function reasonOf(
  text: string,
  evidence: string,
  body = evidence,
  about = "self",
): FactDropReason | null {
  const admission = admit(text, evidence, body, about);
  return admission.admitted ? null : admission.reason;
}

// Since #4205 L2 the model understands the message and code checks only structure: verbatim
// evidence and the secret floor. These pins carry the evidence and identifier checks unchanged.
describe("admitProposedFact", () => {
  it.each<[string, string, string, FactDropReason]>([
    ["no span", "Ich mag Tabellen.", "", "no-evidence"],
    ["a span elsewhere", "Ich mag Tabellen.", "Ich mag Listen", "evidence-not-verbatim"],
    ["a different case", "Ich mag Tabellen.", "ich mag tabellen", "evidence-not-verbatim"],
    // #4206: the provider projection masks an identifier before the model reads the words, so the
    // model's quote holds the placeholder where the person wrote it. The reason is the identifier.
    [
      "a quote with a masked IBAN",
      "Ich zahle von DE89 3704 0044 0532 0130 00.",
      "Ich zahle von [REDACTED]",
      "personal-identifier",
    ],
    [
      "a quote whose masked span is no identifier",
      "Ich mag Tabellen mit Rahmen.",
      "Ich mag [REDACTED] mit Rahmen",
      "evidence-not-verbatim",
    ],
    [
      "a quote ending in a masked IBAN",
      "Mein Konto: Ich zahle von DE89 3704 0044 0532 0130 00. Danke.",
      "Ich zahle von [REDACTED]",
      "personal-identifier",
    ],
    // A made-up quote cannot borrow an identifier said in another sentence of the message.
    [
      "a masked quote opening a sentence after an IBAN elsewhere",
      "Meine IBAN ist DE89 3704 0044 0532 0130 00. Ich mag Tee.",
      "[REDACTED] mag Tee",
      "evidence-not-verbatim",
    ],
    [
      "a masked quote closing a sentence before an IBAN elsewhere",
      "Ich mag Tee. Meine IBAN ist DE89 3704 0044 0532 0130 00.",
      "Ich mag [REDACTED]",
      "evidence-not-verbatim",
    ],
    [
      "a masked quote whose other parts the person never said",
      "Ich zahle von DE89 3704 0044 0532 0130 00.",
      "Ich zahle gern von [REDACTED]",
      "evidence-not-verbatim",
    ],
    // #4205 B1: a number pasted with no-break spaces is still the person's phone number.
    [
      "a quote with a phone number in no-break spaces",
      "Ruf mich an unter +49\u00a0151\u00a01234567.",
      "Ruf mich an unter +49\u00a0151\u00a01234567",
      "personal-identifier",
    ],
    // The projection masks a JSON value holding an identifier whole: the quote is the placeholder.
    [
      "a wholly masked quote of a message with an IBAN",
      "M1_DENIED_IBAN: I pay from DE89 3704 0044 0532 0130 00.",
      "[REDACTED]",
      "personal-identifier",
    ],
    [
      "a wholly masked quote of a message without an identifier",
      "Ich mag Tabellen mit Rahmen.",
      "[REDACTED]",
      "evidence-not-verbatim",
    ],
  ])("drops %s", (_, text, evidence, reason) => {
    expect(reasonOf(text, evidence)).toBe(reason);
  });

  it("drops a statement that holds an identifier the evidence does not show", () => {
    expect(
      reasonOf(
        "Ich zahle von meinem Konto.",
        "Ich zahle von meinem Konto",
        "Ich zahle von DE89 3704 0044 0532 0130 00",
      ),
    ).toBe("personal-identifier");
  });

  // What the model judges is no longer decided by words: past tense, "we", other people,
  // questions, requests, hypotheticals, irony, uncertainty and negation are all admitted here.
  it.each([
    ["a past event", "I bought a new bike last week.", "I bought a new bike last week"],
    ["a team statement", "Wir releasen freitags.", "Wir releasen freitags"],
    ["another person", "Meine Schwester wohnt in Berlin.", "Meine Schwester wohnt in Berlin"],
    ["a question", "Ich mag Tabellen, oder?", "Ich mag Tabellen"],
    ["a hypothetical", "Wenn ich Tabellen mag, sage ich es.", "Wenn ich Tabellen mag"],
    ["a negation", "Ich mag Tabellen nicht.", "Ich mag Tabellen nicht"],
  ])("admits %s, because the model judges it", (_, text, evidence) => {
    expect(admit(text, evidence).admitted).toBe(true);
  });

  // Structure, not words: the stored words are the person's whole clause around the model's quote,
  // found by marks alone, so a cut quote never stores words that say something else.
  it.each([
    ["a negation", "Ich mag Tabellen nicht.", "Ich mag Tabellen", "Ich mag Tabellen nicht"],
    [
      "a condition",
      "I use Vim when I am on the server.",
      "I use Vim",
      "I use Vim when I am on the server",
    ],
    ["a word before the quote", "I never use Vim.", "use Vim", "I never use Vim"],
    ["a cut word", "I don't use Vim.", "I don", "I don't use Vim"],
    [
      "a number",
      "Ich nutze Version 3.5 seit Montag.",
      "Version 3.5",
      "Ich nutze Version 3.5 seit Montag",
    ],
    [
      "a stop before a lower-case word",
      "Ich mag z.B. bei Zahlen Tabellen.",
      "Tabellen",
      "Ich mag z.B. bei Zahlen Tabellen",
    ],
  ])("widens a quote cut before %s to its clause", (_, text, quoted, evidence) => {
    expect(admit(text, quoted)).toMatchObject({ admitted: true, evidence });
  });

  // A stated date is part of the person's clause like any other words (#4205 L3).
  it("widens a quote to its clause with the date the person stated", () => {
    expect(admit("Ich nutze Slack bis 31.12.2027.", "Ich nutze Slack")).toMatchObject({
      admitted: true,
      evidence: "Ich nutze Slack bis 31.12.2027",
    });
    expect(
      admit(
        "Ab heute nutze ich Slack bis zum 14. März 2027.",
        "nutze ich Slack bis zum 14. März 2027",
      ),
    ).toMatchObject({ admitted: true, evidence: "Ab heute nutze ich Slack bis zum 14. März 2027" });
  });

  it("drops a quote across a question or exclamation mark after a short number", () => {
    expect(admit("Ich bin 25! Ich hasse Vim.", "Ich bin 25! Ich hasse Vim")).toEqual({
      admitted: false,
      reason: "not-clause-boundary",
    });
  });

  // A quote may hold a day's stop; widening never joins two statements at a short number's stop.
  it("never widens a quote across the stop after a short number", () => {
    expect(
      admit("Ich nutze PostgreSQL 16. Ich trinke gern Tee.", "Ich trinke gern Tee"),
    ).toMatchObject({ admitted: true, evidence: "Ich trinke gern Tee" });
    expect(admit("Ich nutze PostgreSQL 16. Ich trinke gern Tee.", "PostgreSQL 16")).toMatchObject({
      admitted: true,
      evidence: "Ich nutze PostgreSQL 16",
    });
  });

  it.each([
    [
      "a comma",
      "Ich bevorzuge Tabellen, wenn du Zahlen zeigst.",
      "Ich bevorzuge",
      "Ich bevorzuge Tabellen",
    ],
    ["a stop before a capital", "Hallo. Ich nutze Vim. Danke.", "nutze Vim", "Ich nutze Vim"],
    ["a line", "Hallo\nIch nutze Vim\nDanke", "nutze Vim", "Ich nutze Vim"],
    [
      "quotation marks",
      "Ich sage immer „Ich mag Tabellen“ dazu.",
      "mag Tabellen",
      "Ich mag Tabellen",
    ],
    [
      "a bracket",
      "Ich nutze Vim (meistens auf dem Server).",
      "meistens",
      "meistens auf dem Server",
    ],
    [
      "a mark the quote ends on",
      "Ich mag Tabellen, wirklich.",
      "Ich mag Tabellen,",
      "Ich mag Tabellen,",
    ],
  ])("stops the clause at %s", (_, text, quoted, evidence) => {
    expect(admit(text, quoted)).toMatchObject({ admitted: true, evidence });
  });

  it("keeps the person's clause as they wrote it, case and all", () => {
    expect(admit("iPhone ist mein Telefon.", "iPhone ist mein Telefon")).toMatchObject({
      evidence: "iPhone ist mein Telefon",
    });
    expect(admit("Danke, ich bin Oliver.", "ich bin Oliver")).toMatchObject({
      evidence: "ich bin Oliver",
      sentence: "Danke, ich bin Oliver.",
    });
  });

  it("drops a quote over two sentences", () => {
    expect(reasonOf("Ich mag Tabellen. Ich mag Listen.", "Ich mag Tabellen. Ich mag Listen")).toBe(
      "not-clause-boundary",
    );
  });

  it("keeps the verbatim quote alone when its clause exceeds the evidence bound", () => {
    const text = `Ich nutze ${"sehr ".repeat(90)}gern Vim.`;
    const admission = admitProposedFact({ body: "x", evidence: "Ich nutze", about: "self" }, text);
    expect(admission).toMatchObject({ admitted: true, evidence: "Ich nutze" });
  });

  it("drops a widened clause that holds an identifier", () => {
    expect(reasonOf("Ich zahle von DE89 3704 0044 0532 0130 00 monatlich.", "Ich zahle")).toBe(
      "personal-identifier",
    );
  });

  it.each([
    ["team", "team"],
    ["Team ", "team"],
    ["self", "self"],
    ["other", "self"],
    ["unclear", "self"],
  ])("files a fact the model marks %j as %s", (about, subject) => {
    expect(admit("Wir mögen Tabellen.", "Wir mögen Tabellen", undefined, about)).toMatchObject({
      subject,
    });
  });

  it("gives every admitted fact the same confidence", () => {
    expect(admit("Ich mag Tabellen.", "Ich mag Tabellen")).toMatchObject({ confidence: 0.85 });
  });

  it("reads a decomposed character like the composed one", () => {
    const text = "Ich mag Cafe\u0301 sehr.";
    expect(admit(text, "Ich mag Café sehr").admitted).toBe(true);
  });
});
