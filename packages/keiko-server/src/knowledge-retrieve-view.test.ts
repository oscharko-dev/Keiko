// Tests for the retrieve view's own rules (#4799): an excerpt leaves only when the complete redacted
// document holds it, and a search whose configured embedding model failed is no empty search.

import { describe, expect, it } from "vitest";

import { capExcerpt, type SearchOutcome } from "@oscharko-dev/keiko-local-knowledge";

import { checkProperty } from "../../../tests/support/property-testing.js";
import {
  searchUnavailable,
  snapshotReferences,
  validatedExcerpt,
} from "./knowledge-retrieve-view.js";
import { knowledgeRetrievalMode } from "./knowledge-retrieval-mode.js";

// A configured credential the redactor knows, assembled at runtime as a plain placeholder.
const REDACTED_VALUE = ["synthetic", "credential", "value"].join("-");
const redact = (value: string): string => value.replaceAll(REDACTED_VALUE, "[REDACTED]");

function document(text: string): { readonly source: string; readonly projected: string } {
  return { source: text, projected: redact(text) };
}

describe("validatedExcerpt", () => {
  const prefix = "Die Schadenmeldung wird telefonisch erfasst. ".repeat(30);
  const source = `${prefix}Zugang: ${REDACTED_VALUE} bitte nicht weitergeben.`;

  it("withholds every partial credential at a generated excerpt boundary", async () => {
    await checkProperty({
      name: "validatedExcerpt credential boundary",
      generate: (random) => ({
        padding: random.integer(0, 512),
        cut: random.integer(1, REDACTED_VALUE.length - 1),
      }),
      property: ({ padding, cut }) => {
        const lead = `📄${"a".repeat(padding)}: `;
        const text = `${lead}${REDACTED_VALUE}.`;
        const excerpt = capExcerpt(text, lead.length + cut + 1);
        expect(excerpt.text).toBe(`${lead}${REDACTED_VALUE.slice(0, cut)}…`);
        expect(validatedExcerpt(excerpt, document(text), redact)).toBeUndefined();
      },
    });
  });

  it("withholds an excerpt whose clip cuts a configured credential", () => {
    const cut = source.indexOf(REDACTED_VALUE) + 6;
    const raw = capExcerpt(source, cut + 1);
    expect(raw.shortened).toBe(true);
    const excerpt = validatedExcerpt(raw, document(source), redact);
    expect(excerpt).toBeUndefined();
  });

  it("withholds an excerpt that starts inside a configured credential", () => {
    const raw = { text: source.slice(source.indexOf(REDACTED_VALUE) + 6), shortened: false };
    expect(validatedExcerpt(raw, document(source), redact)).toBeUndefined();
  });

  it("returns a redacted excerpt that holds the whole credential", () => {
    const raw = { text: source.slice(source.indexOf("Zugang")), shortened: false };
    expect(validatedExcerpt(raw, document(source), redact)).toEqual({
      text: "Zugang: [REDACTED] bitte nicht weitergeben.",
      shortened: false,
    });
  });

  it("keeps a recorded cut when the visible credential is redacted", () => {
    const passage = source.slice(source.indexOf("Zugang"));
    const cut = passage.indexOf(REDACTED_VALUE) + REDACTED_VALUE.length;
    const raw = capExcerpt(passage, cut + 1);
    expect(validatedExcerpt(raw, document(source), redact)).toEqual({
      text: "Zugang: [REDACTED]…",
      shortened: true,
    });
  });

  it("returns a clean clipped excerpt unchanged and withholds text outside the document", () => {
    const clean = prefix.repeat(2);
    const raw = capExcerpt(clean, 121);
    expect(raw.shortened).toBe(true);
    expect(validatedExcerpt(raw, document(clean), redact)).toEqual(raw);
    expect(
      validatedExcerpt({ text: "Nicht im Dokument.", shortened: false }, document(clean), redact),
    ).toBeUndefined();
    expect(
      validatedExcerpt({ text: "", shortened: false }, document(clean), redact),
    ).toBeUndefined();
  });

  it("validates a natural ellipsis as part of the unshortened source", () => {
    const raw = { text: "Die Auswahl…", shortened: false };
    expect(validatedExcerpt(raw, document(raw.text), redact)).toEqual(raw);
    expect(validatedExcerpt(raw, document("Die Auswahl"), redact)).toBeUndefined();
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

// Audit of #4831: the search runs over the pods' current index, so it can find a passage of a
// document the turn's snapshot does not hold; such a passage never reaches the model.
describe("snapshotReferences", () => {
  it("keeps only passages of documents in the turn's snapshot", () => {
    const passage = (documentId: string): SearchOutcome["references"][number] =>
      ({ citation: { documentId } }) as unknown as SearchOutcome["references"][number];
    const kept = snapshotReferences(
      [{ documentId: "doc-a" }, { documentId: "doc-b" }],
      [passage("doc-a"), passage("doc-outside"), passage("doc-b")],
    );
    expect(kept.map((reference) => String(reference.citation.documentId))).toEqual([
      "doc-a",
      "doc-b",
    ]);
    expect(snapshotReferences([], [passage("doc-a")])).toEqual([]);
  });
});

// FU-1217-03.3: every way a pod is left without a search by meaning, not only a missing model.
describe("knowledgeRetrievalMode", () => {
  type Diagnostics = SearchOutcome["diagnostics"];
  type Lane = NonNullable<Diagnostics["embeddingLanes"]>[number];

  function search(
    lanes: readonly (readonly [Lane["status"], number])[],
    refused: readonly string[] = [],
  ): { readonly diagnostics: Diagnostics } {
    const embeddingLanes = lanes.map(([status, denseCandidateCount], index) => ({
      status,
      denseCandidateCount,
      capsuleIds: [`pod-${String(index)}`],
    }));
    return {
      diagnostics: {
        embeddingLanes,
        refusedCentralEmbeddingCapsuleIds: refused,
      } as unknown as Diagnostics,
    };
  }

  it("is hybrid only when every searched pod was searched by meaning", () => {
    expect(knowledgeRetrievalMode([search([["searched", 4]])])).toBe("hybrid");
    // A search by meaning that found nothing still ran.
    expect(knowledgeRetrievalMode([search([["searched", 0]])])).toBe("hybrid");
  });

  it.each(["embedding-failed", "policy-denied", "no-vectors", "degraded"] as const)(
    "is keyword-only when the lane ended as %s without a match by meaning",
    (status) => {
      expect(knowledgeRetrievalMode([search([[status, 0]])])).toBe("keyword-only");
    },
  );

  it("is partly keyword-only when some pods were not searched by meaning", () => {
    const failed = search([["embedding-failed", 0]]);
    expect(knowledgeRetrievalMode([search([["searched", 4]]), failed])).toBe("partly-keyword-only");
    expect(knowledgeRetrievalMode([search([["searched", 0]]), failed])).toBe("partly-keyword-only");
    expect(knowledgeRetrievalMode([search([["degraded", 2]])])).toBe("partly-keyword-only");
  });

  it("reports a partly keyword-only shared lane when its dense scan completed without a match", () => {
    const { diagnostics } = search([["degraded", 0]]);
    const outcome = {
      diagnostics: {
        ...diagnostics,
        embeddingLanes: (diagnostics.embeddingLanes ?? []).map((lane) => ({
          ...lane,
          denseSearchRan: true as const,
        })),
      },
    };
    expect(knowledgeRetrievalMode([outcome])).toBe("partly-keyword-only");
  });

  it("leaves out a pod refused for its embedding model, which was not searched at all", () => {
    const lanes = [
      ["searched", 4],
      ["identity-incompatible", 0],
    ] as const;
    expect(knowledgeRetrievalMode([search(lanes, ["pod-1"])])).toBe("hybrid");
    expect(knowledgeRetrievalMode([search(lanes)])).toBe("partly-keyword-only");
  });

  it("counts a pod with keywords but no vectors, although its lane was searched by meaning", () => {
    const shared = (
      status: Lane["status"],
      keywordOnly: readonly string[],
    ): { readonly diagnostics: Diagnostics } => ({
      diagnostics: {
        embeddingLanes: [
          {
            status,
            denseCandidateCount: 0,
            capsuleIds: ["pod-a", "pod-b"],
            keywordOnlyCapsuleIds: keywordOnly,
          },
        ],
      } as unknown as Diagnostics,
    });
    expect(knowledgeRetrievalMode([shared("searched", ["pod-b"])])).toBe("partly-keyword-only");
    expect(knowledgeRetrievalMode([shared("searched", [])])).toBe("hybrid");
    expect(knowledgeRetrievalMode([shared("no-vectors", ["pod-a", "pod-b"])])).toBe("keyword-only");
  });

  it("leaves out a separate empty scope when another scope was searched by meaning", () => {
    const dense = search([["searched", 2]]);
    const empty = search([["no-vectors", 0]]);
    expect(knowledgeRetrievalMode([dense, empty])).toBe("hybrid");
  });

  it("claims no search by meaning when no lane reports one", () => {
    expect(knowledgeRetrievalMode([])).toBe("keyword-only");
    expect(knowledgeRetrievalMode([{ diagnostics: {} as unknown as Diagnostics }])).toBe(
      "keyword-only",
    );
  });
});
