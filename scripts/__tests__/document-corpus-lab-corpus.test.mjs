// Document corpus lab (#4836): the corpus list loader refuses every broken rule before anything runs.
import { describe, expect, it } from "vitest";

import {
  CorpusError,
  extensionOf,
  fileNameFor,
  loadCorpus,
  MAX_ENTRIES,
  MIN_ENTRIES,
  parseCorpus,
  PER_FILE_CEILING_BYTES,
  REQUIRED_PROPERTIES,
  TOTAL_CEILING_BYTES,
  validateCorpus,
} from "../testing/document-corpus-lab/corpus.mjs";
import { CORPUS_PATH } from "../testing/document-corpus-lab/cli.mjs";

function entry(index, overrides = {}) {
  const hex = index.toString(16).padStart(64, "0");
  return {
    id: `doc-${String(index).padStart(3, "0")}`,
    url: `https://example.test/files/doc-${String(index)}.pdf`,
    sha256: hex,
    sizeBytes: 1000 + index,
    licence: "Public domain",
    termsUrl: "https://example.test/terms",
    properties: [REQUIRED_PROPERTIES[index % REQUIRED_PROPERTIES.length]],
    expected: { outcome: "indexed" },
    rationale: "a readable text layer, so it indexes",
    verifiedBy: "structure inspected",
    ...overrides,
  };
}

function validList(count = MIN_ENTRIES) {
  return {
    schemaVersion: 1,
    documents: Array.from({ length: count }, (_value, index) => entry(index)),
  };
}

function problemsWith(mutate) {
  const list = validList();
  mutate(list);
  return validateCorpus(list);
}

describe("document corpus lab: corpus list", () => {
  it("accepts a list that keeps every rule", () => {
    expect(validateCorpus(validList())).toEqual([]);
    expect(validateCorpus(validList(MAX_ENTRIES))).toEqual([]);
  });

  it("refuses a wrong schema version and a missing document list", () => {
    expect(validateCorpus({ schemaVersion: 2, documents: [] })).toEqual([
      "schemaVersion must be 1",
    ]);
    expect(validateCorpus(null)).toEqual(["schemaVersion must be 1"]);
    expect(validateCorpus({ schemaVersion: 1 })).toEqual(["documents must be a list"]);
  });

  it("refuses a list whose entry count is out of range", () => {
    expect(validateCorpus(validList(MIN_ENTRIES - 1)).join()).toContain("entries");
    expect(validateCorpus(validList(MAX_ENTRIES + 1)).join()).toContain("entries");
  });

  it("refuses a missing property, an unknown property and a repeated one", () => {
    const missing = problemsWith((list) => {
      for (const item of list.documents) item.properties = ["acroform"];
    });
    expect(missing).toContain("no entry covers the property xfa");
    expect(problemsWith((list) => (list.documents[0].properties = ["shiny"]))).toContain(
      "entry 0: unknown property shiny",
    );
    expect(problemsWith((list) => (list.documents[0].properties = []))).toContain(
      "entry 0: properties must be a non-empty list",
    );
    expect(problemsWith((list) => (list.documents[0].properties = ["xfa", "xfa"]))).toContain(
      "entry 0: a property is listed twice",
    );
  });

  it("accepts a required property declared uncovered with a reason, and nothing looser", () => {
    const withoutXfa = (list) => {
      for (const item of list.documents) {
        if (item.properties.includes("xfa")) item.properties = ["acroform"];
      }
    };
    const declared = (uncovered) =>
      problemsWith((list) => {
        withoutXfa(list);
        list.uncoveredProperties = uncovered;
      });
    expect(declared([{ property: "xfa", reason: "no source with clear terms" }])).toEqual([]);
    expect(declared([{ property: "xfa", reason: " " }])).toEqual([
      "uncoveredProperties 0: needs a reason",
    ]);
    expect(declared([{ property: "shiny", reason: "r" }])).toEqual([
      "uncoveredProperties 0: names no required property",
      "no entry covers the property xfa",
    ]);
    expect(
      declared([
        { property: "xfa", reason: "r" },
        { property: "xfa", reason: "r" },
      ]),
    ).toEqual(["uncoveredProperties 1: xfa is declared twice"]);
    expect(declared("xfa")).toEqual([
      "uncoveredProperties must be a list",
      "no entry covers the property xfa",
    ]);
    expect(
      problemsWith((list) => (list.uncoveredProperties = [{ property: "xfa", reason: "r" }])),
    ).toEqual(["uncoveredProperties 0: an entry covers xfa, so it is not uncovered"]);
  });

  it("refuses duplicate ids, digests and addresses", () => {
    const problems = problemsWith((list) => {
      list.documents[1] = {
        ...list.documents[1],
        id: list.documents[0].id,
        sha256: list.documents[0].sha256,
        url: list.documents[0].url,
      };
    });
    expect(problems).toEqual(
      expect.arrayContaining([
        `duplicate id ${validList().documents[0].id}`,
        `duplicate sha256 ${validList().documents[0].sha256}`,
        `duplicate url ${validList().documents[0].url}`,
      ]),
    );
  });

  it("refuses an http address, credentials, a foreign extension and bad terms", () => {
    expect(problemsWith((list) => (list.documents[0].url = "http://example.test/a.pdf"))).toContain(
      "entry 0: url must be an https address",
    );
    expect(
      problemsWith((list) => (list.documents[0].url = "https://u:p@example.test/a.pdf")),
    ).toContain("entry 0: url must be an https address");
    expect(
      problemsWith((list) => (list.documents[0].url = "https://example.test/a.exe")),
    ).toContain("entry 0: url must name a pdf/docx/xlsx/pptx file");
    expect(
      problemsWith((list) => (list.documents[0].url = "https://example.test/a%ZZ.pdf")),
    ).toContain("entry 0: url must name a pdf/docx/xlsx/pptx file");
    expect(problemsWith((list) => (list.documents[0].termsUrl = "ftp://example.test"))).toContain(
      "entry 0: termsUrl must be an https address",
    );
    expect(problemsWith((list) => (list.documents[0].url = "not a url"))).toContain(
      "entry 0: url must be an https address",
    );
  });

  it("refuses sizes over the per-file and the total ceiling", () => {
    expect(
      problemsWith((list) => (list.documents[0].sizeBytes = PER_FILE_CEILING_BYTES + 1)),
    ).toContain(
      `entry 0: sizeBytes must be a whole number from 1 to ${String(PER_FILE_CEILING_BYTES)}`,
    );
    expect(problemsWith((list) => (list.documents[0].sizeBytes = 0)).join()).toContain("sizeBytes");
    const total = problemsWith((list) => {
      for (const item of list.documents) item.sizeBytes = PER_FILE_CEILING_BYTES;
    });
    expect(total.join()).toContain(`over ${String(TOTAL_CEILING_BYTES)}`);
  });

  it("refuses malformed ids, digests, texts and non-object entries", () => {
    expect(problemsWith((list) => (list.documents[0].id = "Bad Id")).join()).toContain(
      "entry 0: id must match",
    );
    expect(problemsWith((list) => (list.documents[0].sha256 = "ABC"))).toContain(
      "entry 0: sha256 must be 64 lower-case hex digits",
    );
    expect(problemsWith((list) => (list.documents[0].licence = " "))).toContain(
      "entry 0: licence must be a non-empty text",
    );
    expect(problemsWith((list) => (list.documents[0] = "x"))).toContain(
      "entry 0: must be an object",
    );
  });

  it("checks the expectation: closed outcomes, a cause only for a failure", () => {
    expect(
      problemsWith((list) => (list.documents[0].expected = { outcome: "fine" })).join(),
    ).toContain("expected.outcome must be one of");
    expect(problemsWith((list) => (list.documents[0].expected = { outcome: "failed" }))).toContain(
      "entry 0: a failed expectation needs a closed cause code",
    );
    expect(
      problemsWith(
        (list) => (list.documents[0].expected = { outcome: "failed", cause: "free text" }),
      ),
    ).toContain("entry 0: a failed expectation needs a closed cause code");
    expect(
      problemsWith(
        (list) =>
          (list.documents[0].expected = {
            outcome: "failed",
            cause: "DISCOVERY_FAILED:PARSER_FAIL",
          }),
      ),
    ).toContain("entry 0: a failed expectation needs a closed cause code");
    expect(
      problemsWith((list) => (list.documents[0].expected = { outcome: "indexed", cause: "X" })),
    ).toContain("entry 0: only a failed expectation carries a cause");
    expect(
      problemsWith(
        (list) =>
          (list.documents[0].expected = {
            outcome: "failed",
            cause: "DISCOVERY_FAILED:PARSER_FAILED",
          }),
      ),
    ).toEqual([]);
    expect(problemsWith((list) => (list.documents[0].expected = { outcome: "undecided" }))).toEqual(
      [],
    );
  });

  it("parses with a line-ending independent digest and throws a CorpusError on any problem", () => {
    const text = JSON.stringify(validList(), null, 2);
    const parsed = parseCorpus(text);
    expect(parsed.documents).toHaveLength(MIN_ENTRIES);
    expect(parseCorpus(text.replaceAll("\n", "\r\n")).digest).toBe(parsed.digest);
    expect(() => parseCorpus("{")).toThrow(CorpusError);
    expect(() => parseCorpus(JSON.stringify({ schemaVersion: 1, documents: [] }))).toThrow(
      CorpusError,
    );
  });

  it("names files by id and the extension of the address", () => {
    expect(extensionOf("https://example.test/a/Report%20Final.DOCX")).toBe("docx");
    expect(extensionOf("https://example.test/a/noext")).toBeUndefined();
    expect(extensionOf("http://example.test/a.pdf")).toBeUndefined();
    expect(fileNameFor({ id: "x-1", url: "https://example.test/f.xlsx?raw=1" })).toBe("x-1.xlsx");
  });

  it("keeps the committed corpus list valid", () => {
    const corpus = loadCorpus(CORPUS_PATH);
    expect(corpus.documents.length).toBeGreaterThanOrEqual(MIN_ENTRIES);
  });
});
