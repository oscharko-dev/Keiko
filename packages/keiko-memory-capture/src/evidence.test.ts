import { describe, expect, it } from "vitest";

import { REDACTION_PLACEHOLDER } from "@oscharko-dev/keiko-security";

import {
  EVIDENCE_MAX_CHARS,
  isMarkedAsQuoted,
  originalSpan,
  verbatimEvidenceDropReason,
} from "./evidence.js";

// The verbatim-evidence check stays when the deletion steps of #4205 remove the admission chain.
describe("verbatimEvidenceDropReason", () => {
  const text = "Ich bevorzuge Tabellen und ich brauche Hilfe beim Bericht";

  it("keeps the person's own words", () => {
    expect(verbatimEvidenceDropReason("Ich bevorzuge Tabellen", text)).toBeNull();
  });

  it.each([
    ["no words", "...", "no-evidence"],
    ["words the person did not write", "Ich bevorzuge Listen", "evidence-not-verbatim"],
    ["a changed case", "ich bevorzuge Tabellen", "evidence-not-verbatim"],
  ])("drops %s", (_, evidence, reason) => {
    expect(verbatimEvidenceDropReason(evidence, text)).toBe(reason);
  });

  it("keeps a quote exactly at the evidence bound and drops one character more", () => {
    const atBound = "x".repeat(EVIDENCE_MAX_CHARS);
    const overBound = `${atBound}x`;
    expect(verbatimEvidenceDropReason(atBound, overBound)).toBeNull();
    expect(verbatimEvidenceDropReason(overBound, overBound)).toBe("evidence-too-long");
  });

  // #4206: the provider projection masks an identifier before the model reads the words, so the
  // model's quote holds the placeholder where the person wrote it. The reason is the identifier.
  // These pins carry the masked-identifier path past the removal of the admission chain.
  it.each([
    [
      "a quote with a masked IBAN",
      "Ich zahle von DE89 3704 0044 0532 0130 00.",
      `Ich zahle von ${REDACTION_PLACEHOLDER}`,
      "personal-identifier",
    ],
    [
      "a wholly masked quote of a message with an IBAN",
      "I pay from DE89 3704 0044 0532 0130 00.",
      REDACTION_PLACEHOLDER,
      "personal-identifier",
    ],
    [
      "a quote whose masked span is no identifier",
      "Ich mag Tabellen mit Rahmen.",
      `Ich mag ${REDACTION_PLACEHOLDER} mit Rahmen`,
      "evidence-not-verbatim",
    ],
    [
      "a wholly masked quote of a message without an identifier",
      "Ich mag Tabellen mit Rahmen.",
      REDACTION_PLACEHOLDER,
      "evidence-not-verbatim",
    ],
    [
      "a masked quote borrowing an IBAN from another sentence",
      "Meine IBAN ist DE89 3704 0044 0532 0130 00. Ich mag Tee.",
      `${REDACTION_PLACEHOLDER} mag Tee`,
      "evidence-not-verbatim",
    ],
    [
      "a masked quote whose other parts the person never said",
      "Ich zahle von DE89 3704 0044 0532 0130 00.",
      `Ich zahle gern von ${REDACTION_PLACEHOLDER}`,
      "evidence-not-verbatim",
    ],
  ])("reads %s", (_, text, evidence, reason) => {
    expect(verbatimEvidenceDropReason(evidence, text)).toBe(reason);
  });
});

describe("originalSpan", () => {
  it("finds the person's words behind one closing stop the model added", () => {
    expect(originalSpan("Ich mag  Tee, schwarz", "Ich mag Tee.")).toBe("Ich mag  Tee");
  });

  it("matches across Unicode normalization and runs of whitespace", () => {
    const decomposed = "Ich mag Cafe\u0301  sehr";
    expect(originalSpan(decomposed, "Ich mag Café sehr")).toBe("Ich mag Café  sehr");
  });

  it("returns a quote the person did not say unchanged", () => {
    expect(originalSpan("Ich mag Tee", "Ich mag Kaffee.")).toBe("Ich mag Kaffee.");
  });
});

describe("isMarkedAsQuoted", () => {
  it.each([
    ["quotation marks", 'Er schrieb: "Ich mag Tabellen"', "Ich mag"],
    ["inline code", "Nimm `ich mag Tabellen` als Beispiel", "ich mag"],
    ["a quoted line", "> Ich mag Tabellen", "Ich mag"],
    ["an escaped quoted line", "&gt; Ich mag Tabellen", "Ich mag"],
    ["German quotation marks", "Er schrieb „Ich mag Tabellen“ dazu", "Ich mag"],
    ["single quotation marks", "He wrote 'I like tables' once", "I like"],
    ["a backtick fence", "Beispiel:\n```\nIch mag Tabellen\n```", "Ich mag"],
    ["a tilde fence", "Beispiel:\n~~~\nIch mag Tabellen\n~~~", "Ich mag"],
    ["a fence left open to the end", "Beispiel:\n```\nIch mag Tabellen", "Ich mag"],
    ["inline code of two backticks", "Nimm ``ich `mag` Tabellen`` dazu", "Tabellen"],
  ])("reads %s from punctuation alone", (_, text, words) => {
    expect(isMarkedAsQuoted(text, text.indexOf(words))).toBe(true);
  });

  it.each([
    ["words after a closed fence", "```\ncode\n```\nIch mag Tabellen", "Ich mag"],
    ["words after closed inline code", "Nimm `x` und ich mag Tabellen", "ich mag"],
    ["an unmatched backtick run", "Nimm `` und ich mag Tabellen", "ich mag"],
    ["an elision that opens nothing", "Die '90er mag ich sehr", "mag ich"],
    ["a leading elision", "'cause I like tables", "I like"],
    ["a greater-than sign inside a line", "Drei > zwei und ich mag Tabellen", "ich mag"],
  ])("reads %s as the person's own words", (_, text, words) => {
    expect(isMarkedAsQuoted(text, text.indexOf(words))).toBe(false);
  });

  it("reads an apostrophe inside a word as no quote", () => {
    const text = "I don't like tables";
    expect(isMarkedAsQuoted(text, text.indexOf("like"))).toBe(false);
  });
});
