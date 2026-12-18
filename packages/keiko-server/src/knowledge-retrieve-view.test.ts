// Tests for the retrieve view's own rules (#4799): an excerpt leaves only when the complete redacted
// document holds it, and a search whose configured embedding model failed is no empty search.

import { describe, expect, it } from "vitest";

import type { SearchOutcome } from "@oscharko-dev/keiko-local-knowledge";

import { searchUnavailable, validatedExcerpt } from "./knowledge-retrieve-view.js";

const SECRET = "Zq7Lm2Vx9Rt4Kp8Wn3Hd6Ys1";
const redact = (value: string): string => value.replaceAll(SECRET, "[REDACTED]");

function document(text: string): { readonly source: string; readonly projected: string } {
  return { source: text, projected: redact(text) };
}

describe("validatedExcerpt", () => {
  const prefix = "Die Schadenmeldung wird telefonisch erfasst. ".repeat(30);
  const source = `${prefix}Zugang: ${SECRET} bitte nicht weitergeben.`;

  it("withholds an excerpt whose clip cuts a configured credential", () => {
    const cut = source.indexOf(SECRET) + 6;
    const raw = `${source.slice(0, cut)}…`;
    const excerpt = validatedExcerpt(raw, document(source), redact);
    expect(excerpt).toBeUndefined();
  });

  it("withholds an excerpt that starts inside a configured credential", () => {
    const raw = source.slice(source.indexOf(SECRET) + 6);
    expect(validatedExcerpt(raw, document(source), redact)).toBeUndefined();
  });

  it("returns a redacted excerpt that holds the whole credential", () => {
    const raw = source.slice(source.indexOf("Zugang"));
    expect(validatedExcerpt(raw, document(source), redact)).toBe(
      "Zugang: [REDACTED] bitte nicht weitergeben.",
    );
  });

  it("returns a clean clipped excerpt unchanged and withholds text outside the document", () => {
    const clean = prefix.repeat(2);
    const raw = `${clean.slice(0, 120)}…`;
    expect(validatedExcerpt(raw, document(clean), redact)).toBe(raw);
    expect(validatedExcerpt("Nicht im Dokument.", document(clean), redact)).toBeUndefined();
    expect(validatedExcerpt("", document(clean), redact)).toBeUndefined();
  });
});

function outcome(
  references: number,
  noEvidenceReason?: SearchOutcome["noEvidenceReason"],
): SearchOutcome {
  return {
    references: Array.from(
      { length: references },
      () => ({}),
    ) as unknown as SearchOutcome["references"],
    ...(noEvidenceReason === undefined ? {} : { noEvidenceReason }),
    diagnostics: {} as SearchOutcome["diagnostics"],
  };
}

describe("searchUnavailable", () => {
  it("reports a failed configured embedding model that left nothing found", () => {
    expect(
      searchUnavailable({ outcomes: [outcome(0, "embedding-failed")], denseConfigured: true }),
    ).toBe(true);
  });

  it("keeps an empty keyword-only search and a search that still found passages", () => {
    expect(
      searchUnavailable({ outcomes: [outcome(0, "embedding-failed")], denseConfigured: false }),
    ).toBe(false);
    expect(
      searchUnavailable({
        outcomes: [outcome(0, "embedding-failed"), outcome(2)],
        denseConfigured: true,
      }),
    ).toBe(false);
    expect(searchUnavailable({ outcomes: [outcome(0, "no-vectors")], denseConfigured: true })).toBe(
      false,
    );
  });
});
