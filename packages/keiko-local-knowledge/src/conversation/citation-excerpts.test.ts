import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { CitationReference, KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import { redact } from "@oscharko-dev/keiko-security";

import { freshStore } from "../_support.js";
import { insertDocumentTextRow } from "../discovery/persist.js";
import { seedCapsuleSourceAndDocument, type SeededFixture } from "../indexing/_support.js";
import type { KnowledgeStore } from "../store.js";
import {
  capExcerpt,
  readCappedCitationExcerpt,
  readCitationExcerpt,
  readRedactedCitationExcerpt,
} from "./citation-excerpts.js";

interface Fixture {
  readonly store: KnowledgeStore;
  readonly cleanup: () => void;
  readonly seeded: SeededFixture;
}

let fixture: Fixture | undefined;

beforeEach(() => {
  const { store, cleanup } = freshStore();
  fixture = { store, cleanup, seeded: seedCapsuleSourceAndDocument(store) };
});

afterEach(() => {
  fixture?.cleanup();
  fixture = undefined;
});

function getFixture(): Fixture {
  if (fixture === undefined) throw new Error("fixture not initialised");
  return fixture;
}

function citation(overrides: Partial<CitationReference> = {}): CitationReference {
  const { seeded } = getFixture();
  return {
    capsuleId: seeded.capsuleId,
    sourceId: seeded.sourceId,
    documentId: seeded.documentId,
    chunkId: "chunk-1" as CitationReference["chunkId"],
    safeDisplayName: "sample.txt",
    ...overrides,
  };
}

function insertText(text: string): void {
  const { store, seeded } = getFixture();
  insertDocumentTextRow(
    store._internal.db,
    store._internal.contentCipher,
    seeded.capsuleId,
    seeded.documentId,
    text,
  );
}

describe("readCitationExcerpt", () => {
  it("reads bounded character spans without materializing the full fallback text", () => {
    insertText("0123456789abcdef");
    expect(
      readCitationExcerpt(
        getFixture().store,
        getFixture().seeded.capsuleId,
        citation({ characterStart: 2, characterEnd: 6 }),
        20,
      ),
    ).toBe("2345");
  });

  it("returns an empty excerpt when a stored span is unavailable", () => {
    expect(
      readCitationExcerpt(
        getFixture().store,
        getFixture().seeded.capsuleId,
        citation({ characterStart: 2, characterEnd: 6 }),
      ),
    ).toBe("");
  });

  it("falls back to the small-document text projection and caps long excerpts", () => {
    insertText("  alpha beta gamma delta  ");
    const excerpt = readCitationExcerpt(
      getFixture().store,
      getFixture().seeded.capsuleId,
      citation(),
      10,
    );
    expect(excerpt.startsWith("alpha be")).toBe(true);
    expect(excerpt.length).toBeLessThanOrEqual(11);
  });

  it("clamps fallback start and end offsets independently", () => {
    insertText("abcdefghij");
    expect(
      readCitationExcerpt(
        getFixture().store,
        getFixture().seeded.capsuleId,
        citation({ characterStart: 3 }),
        4,
      ),
    ).toBe("defg");
    expect(
      readCitationExcerpt(
        getFixture().store,
        getFixture().seeded.capsuleId,
        citation({ characterEnd: 4 }),
        8,
      ),
    ).toBe("abcd");
  });

  it("reports a budget cut on a legacy citation carrying only a start offset", () => {
    insertText("abcdefghij");
    const { store, seeded } = getFixture();
    expect(
      readCappedCitationExcerpt(store, seeded.capsuleId, citation({ characterStart: 3 }), 4),
    ).toEqual({ text: "def…", shortened: true });
    expect(
      readCappedCitationExcerpt(store, seeded.capsuleId, citation({ characterStart: 6 }), 4),
    ).toEqual({ text: "ghij", shortened: false });
  });

  it("returns an empty fallback excerpt when the document text row is missing", () => {
    expect(
      readCitationExcerpt(getFixture().store, "missing-cap" as KnowledgeCapsuleId, citation()),
    ).toBe("");
  });
});

describe("readRedactedCitationExcerpt", () => {
  // Built at run time, so no scanner takes the source for a credential.
  const key = ["sk", "proj", "Zq7Lm2Vx9".repeat(4)].join("-");
  const text = `Deployment notes. The service key is ${key} and rotates monthly.`;
  const keyAt = text.indexOf(key);

  function redacted(start: number, end: number, maxChars = 900): string {
    return readRedactedCitationExcerpt(
      getFixture().store,
      getFixture().seeded.capsuleId,
      citation({ characterStart: start, characterEnd: end }),
      (value) => redact(value),
      maxChars,
    );
  }

  it.each([
    { edge: "the passage ends inside it", start: 0, end: keyAt + 14, kept: "The service key is" },
    {
      edge: "the passage starts inside it",
      start: keyAt + 14,
      end: text.length,
      kept: "and rotates monthly.",
    },
    { edge: "the passage lies inside it", start: keyAt + 3, end: keyAt + 20, kept: "" },
  ])("shows no part of a credential when $edge", ({ start, end, kept }) => {
    insertText(text);
    const excerpt = redacted(start, end);
    expect(excerpt).toContain(kept);
    expect(excerpt).not.toContain("Zq7");
    expect(excerpt).not.toContain("sk-pr");
  });

  it("masks a credential whole when the passage holds it", () => {
    insertText(text);
    expect(redacted(0, text.length)).toBe(
      "Deployment notes. The service key is [REDACTED] and rotates monthly.",
    );
  });

  it("applies the selected content policy with the label before the passage", () => {
    const value = "customer-owned-example";
    const text = `password: "${value}"\nAfterwards the service restarts.`;
    insertText(text);
    expect(redacted(text.indexOf(value), text.length)).not.toContain(value);
    expect(redacted(text.indexOf(value), text.length)).toContain("the service restarts.");
    expect(
      readRedactedCitationExcerpt(
        getFixture().store,
        getFixture().seeded.capsuleId,
        citation({ characterStart: text.indexOf(value), characterEnd: text.length }),
        (body) => body,
      ),
    ).toContain(value);
  });

  it("does not mistake the same public word for the masked occurrence at the citation", () => {
    const value = "customer-owned-example";
    const line = `${value}\npassword: "${value}"`;
    insertText(line);
    expect(redacted(0, value.length)).toBe(value);
    expect(redacted(line.lastIndexOf(value), line.length - 1)).not.toContain(value);
  });

  it("masks a configured secret that the passage edge would split", () => {
    const secret = "configured-value-Zq7Lm2";
    const sentence = `The relay signs with ${secret} at night.`;
    insertText(sentence);
    const excerpt = readRedactedCitationExcerpt(
      getFixture().store,
      getFixture().seeded.capsuleId,
      citation({ characterStart: 0, characterEnd: sentence.indexOf(secret) + 12 }),
      Object.assign((value: string): string => redact(value, [secret]), { secrets: [secret] }),
    );
    expect(excerpt).toContain("The relay signs with");
    expect(excerpt).not.toContain("configured-v");
  });

  // The deployment's rules read the passage as it is written: a mask put in beforehand could
  // change how they take the rest.
  it("hands an unsplit passage to the deployment's redactor as it is written", () => {
    const token = ["ghp", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_");
    const yaml = `key: ${token}, spare\nsecret:\n  value: CANARYq7\n`;
    insertText(yaml);
    expect(redacted(0, yaml.length)).not.toContain("CANARYq7");
  });

  it("redacts before the length limit cuts", () => {
    insertText(text);
    const excerpt = redacted(0, text.length, keyAt + 6);
    expect(excerpt).not.toContain("sk-pr");
    expect(excerpt.startsWith("Deployment notes.")).toBe(true);
  });

  it("returns a passage without credentials exactly as stored", () => {
    insertText(text);
    expect(redacted(0, 17)).toBe("Deployment notes.");
    expect(redacted(text.indexOf("rotates"), text.length)).toBe("rotates monthly.");
  });

  it("sees a private key block whose marker hides a format character", () => {
    const line = `${"Zq7Lm2Vx9".repeat(7)}\n`;
    const marker = "PRIVATE\u200B KEY";
    const block = `-----BEGIN ${marker}-----\n${line.repeat(50)}-----END ${marker}-----`;
    insertText(`Before.\n${block}\nAfter.`);
    expect(redacted(1_600, 1_720)).not.toContain("Zq7");
  });

  it("sees a private key block whole, however far its ends lie", () => {
    const line = `${"Zq7Lm2Vx9".repeat(7)}\n`;
    const block = `-----BEGIN PRIVATE KEY-----\n${line.repeat(50)}-----END PRIVATE KEY-----`;
    insertText(`Before.\n${block}\nAfter.`);
    const inside = "Before.\n".length + 1_600;
    expect(redacted(inside, inside + 120)).not.toContain("Zq7");
  });

  it("joins the windows of a progressively extracted document", () => {
    const { store, seeded } = getFixture();
    const cut = keyAt + 10;
    for (const [index, [from, to]] of [
      [0, cut],
      [cut, text.length],
    ].entries()) {
      store._internal.db
        .prepare(
          "INSERT INTO document_text_windows (capsule_id, document_id, window_index, character_start, character_end, normalized_text) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(
          String(seeded.capsuleId),
          String(seeded.documentId),
          index,
          from ?? 0,
          to ?? 0,
          store._internal.contentCipher.sealText(text.slice(from, to)),
        );
    }
    const excerpt = redacted(0, cut);
    expect(excerpt).toContain("The service key is");
    expect(excerpt).not.toContain("sk-pr");
  });
});

describe("capExcerpt", () => {
  it("keeps Unicode characters whole within the stated bound", () => {
    expect(capExcerpt("a😀z", 3)).toEqual({ text: "a…", shortened: true });
  });

  it("distinguishes a document's ellipsis from a cut at the default ceiling", () => {
    expect(capExcerpt("see more…", 12_288)).toEqual({ text: "see more…", shortened: false });
    const result = capExcerpt("x".repeat(12_289), 12_288);
    expect(result).toEqual({ text: `${"x".repeat(12_287)}…`, shortened: true });
  });
});
