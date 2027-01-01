// Document corpus lab (#4836): event tracking, judging, the negative control's damage and the result.
import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { INDEXING_EMBEDDING_STOPPED_ERROR_CODES } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-records";
import { describe, expect, it } from "vitest";

import {
  breakZipCentralDirectory,
  isRedAtRightPlace,
  NEGATIVE_CONTROL_CAUSE,
  PDF_KEEP_BYTES,
  selectControlEntries,
  truncatePdf,
} from "../testing/document-corpus-lab/negative-control.mjs";
import {
  causeProblems,
  createDocumentTracker,
  INTERRUPTED_CODE,
  safeCause,
  safeErrorName,
  closedCauses,
  isClosedCause,
  judge,
  mergeResumed,
  messageDigest,
  outcomeKey,
} from "../testing/document-corpus-lab/outcome.mjs";
import {
  buildResult,
  compareResults,
  EXIT_BENCH_FAILURE,
  EXIT_FINDINGS,
  EXIT_OK,
  failedResult,
  stableProjection,
  toMarkdown,
} from "../testing/document-corpus-lab/result.mjs";
import { buildDocx, buildTextPdf } from "../testing/document-corpus-lab/test-documents.mjs";

const doc = (name) => `doc:cap:src:${name}`;

describe("document corpus lab: event tracking", () => {
  it("keeps an open code or error name only as a digest, never as the product's text", () => {
    const tracker = createDocumentTracker();
    const leaky = "C:/Users/someone/private/a.pdf | quoted page text";
    tracker.observe({ kind: "document-failed", relativePath: "a.pdf", error: { code: leaky } });
    const cause = tracker.snapshot()["a.pdf"].cause;
    expect(cause).toMatch(/^open:[0-9a-f]{16}$/u);
    expect(causeProblems({ outcome: "failed", cause })).toEqual(["cause-outside-closed-set"]);
    expect(safeCause("DISCOVERY_FAILED:MALFORMED_INPUT")).toBe("DISCOVERY_FAILED:MALFORMED_INPUT");
    expect(safeCause(INTERRUPTED_CODE)).toBe(INTERRUPTED_CODE);
    expect(safeCause(undefined)).toMatch(/^open:/u);
    expect(safeErrorName("TypeError")).toBe("TypeError");
    expect(safeErrorName(leaky)).toMatch(/^unnamed-error:[0-9a-f]{16}$/u);
    expect(safeErrorName(42)).toMatch(/^unnamed-error:/u);
  });

  it("attributes an event only to the exact name the lab placed", () => {
    const tracker = createDocumentTracker({ placed: new Set(["doc-a.pdf"]) });
    for (const relativePath of ["../../elsewhere/doc-a.pdf", "sub/doc-a.pdf", "C:\\x\\doc-a.pdf"]) {
      tracker.observe({ kind: "document-extracted", documentId: relativePath, relativePath });
    }
    tracker.observe({ kind: "document-extracted", documentId: "a", relativePath: "doc-a.pdf" });
    expect(Object.keys(tracker.snapshot())).toEqual(["(unattributed)", "doc-a.pdf"]);
  });

  it("counts a discovery as a document seen, without settling it", () => {
    const tracker = createDocumentTracker({ placed: new Set(["a.pdf", "b.pdf"]) });
    tracker.observe({ kind: "document-discovered", relativePath: "a.pdf" });
    tracker.observe({ kind: "document-discovered", relativePath: "b.pdf" });
    tracker.observe({ kind: "document-extracted", documentId: "a", relativePath: "a.pdf" });
    expect(tracker.seenCount()).toBe(2);
    expect(tracker.settledCount()).toBe(0);
    expect(Object.keys(tracker.snapshot())).toEqual(["a.pdf"]);
    // A discovery of a path the lab did not place leaves its trace, a finding.
    tracker.observe({ kind: "document-discovered", relativePath: "C:/x/elsewhere.pdf" });
    expect(Object.keys(tracker.snapshot())).toEqual(["(unattributed)", "a.pdf"]);
  });

  it("counts every unattributed settle event, as the product counts every such document", () => {
    const tracker = createDocumentTracker({ placed: new Set(["a.pdf"]) });
    const failure = { code: "DISCOVERY_FAILED:READ_FAILED", message: "m" };
    tracker.observe({ kind: "document-failed", error: failure });
    tracker.observe({ kind: "document-failed", error: failure });
    tracker.observe({ kind: "document-failed", relativePath: "a.pdf", error: failure });
    tracker.observe({ kind: "document-failed", relativePath: "a.pdf", error: failure });
    expect(tracker.settledCount()).toBe(3);
    expect(Object.keys(tracker.snapshot())).toEqual(["(unattributed)", "a.pdf"]);
  });

  it("keeps per document only outcomes, closed codes, digests and counts", () => {
    const tracker = createDocumentTracker();
    for (const event of [
      { kind: "job-started" },
      { kind: "document-extracted", documentId: doc("a.pdf"), relativePath: "a.pdf" },
      { kind: "document-chunked", documentId: doc("a.pdf"), chunkCount: 3 },
      { kind: "document-embedded", documentId: doc("a.pdf"), vectorCount: 2 },
      { kind: "document-embedded", documentId: doc("a.pdf"), vectorCount: 1 },
      { kind: "document-extracted", documentId: doc("b.docx"), relativePath: "sub/b.docx" },
      {
        kind: "document-failed",
        relativePath: "c.pdf",
        error: { code: "DISCOVERY_FAILED:MALFORMED_INPUT", message: "secret text" },
      },
      // The product names a skipped document only by id, after its extraction event.
      { kind: "document-extracted", documentId: doc("d.pdf"), relativePath: "d.pdf" },
      { kind: "document-skipped", documentId: doc("d.pdf"), reason: "unsupported" },
      { kind: "document-extracted", documentId: doc("e.pdf"), relativePath: "e.pdf" },
      { kind: "document-chunked", documentId: doc("e.pdf"), chunkCount: 2 },
      { kind: "document-failed", documentId: "unknown", error: { code: "X", message: "" } },
    ]) {
      tracker.observe(event);
    }
    const snapshot = tracker.snapshot();
    expect(snapshot["a.pdf"]).toEqual({ outcome: "indexed", chunks: 3, vectors: 3 });
    expect(snapshot["b.docx"]).toEqual({ outcome: "empty", chunks: 0, vectors: 0 });
    expect(snapshot["c.pdf"]).toEqual({
      outcome: "failed",
      cause: "DISCOVERY_FAILED:MALFORMED_INPUT",
      messageSha256: messageDigest("secret text"),
      chunks: 0,
      vectors: 0,
    });
    expect(JSON.stringify(snapshot)).not.toContain("secret text");
    expect(snapshot["d.pdf"].outcome).toBe("skipped-unsupported");
    expect(snapshot["e.pdf"]).toEqual({ outcome: "not-embedded", chunks: 2, vectors: 0 });
    expect(snapshot["(unattributed)"].outcome).toBe("failed");
    expect(tracker.settledCount()).toBe(4);
  });

  it("names a resumed run's skips through the ids an earlier run learned", () => {
    const first = createDocumentTracker();
    for (const name of ["u.pdf", "v.pdf"]) {
      first.observe({ kind: "document-extracted", documentId: doc(name), relativePath: name });
    }
    first.observe({ kind: "document-skipped", documentId: doc("v.pdf"), reason: "unsupported" });
    // The resumed run reports unchanged and already-embedded documents with no extraction event.
    const resumed = createDocumentTracker({ names: first.names() });
    resumed.observe({ kind: "document-skipped", documentId: doc("u.pdf"), reason: "unchanged" });
    resumed.observe({ kind: "document-skipped", documentId: doc("v.pdf"), reason: "unsupported" });
    resumed.observe({
      kind: "document-skipped",
      documentId: doc("v.pdf"),
      reason: "already-embedded",
    });
    expect(resumed.snapshot()["u.pdf"].outcome).toBe("unchanged");
    expect(resumed.snapshot()["v.pdf"].outcome).toBe("skipped-unsupported");
    expect(resumed.snapshot()["(unattributed)"]).toBeUndefined();
    const unseeded = createDocumentTracker();
    unseeded.observe({ kind: "document-skipped", documentId: doc("u.pdf"), reason: "unchanged" });
    expect(Object.keys(unseeded.snapshot())).toEqual(["(unattributed)"]);
    expect(messageDigest(undefined)).toBe(messageDigest(""));
  });

  it("merges a cancelled and a resumed run into the final state", () => {
    const first = { "a.pdf": { outcome: "indexed" }, "b.pdf": { outcome: "failed", cause: "C" } };
    const resumed = {
      "a.pdf": { outcome: "unchanged" },
      "b.pdf": { outcome: "failed", cause: "C" },
      "c.pdf": { outcome: "indexed" },
    };
    expect(mergeResumed(first, resumed)).toEqual({
      "a.pdf": { outcome: "indexed" },
      "b.pdf": { outcome: "failed", cause: "C" },
      "c.pdf": { outcome: "indexed" },
    });
    expect(mergeResumed({ "a.pdf": { outcome: "indexed" } }, {})).toEqual({
      "a.pdf": { outcome: "indexed" },
    });
    expect(mergeResumed({}, { "n.pdf": { outcome: "unchanged" } })).toEqual({
      "n.pdf": { outcome: "unchanged" },
    });
  });

  it("projects a state to its outcome, cause and digest", () => {
    expect(outcomeKey(undefined)).toBe("missing");
    expect(outcomeKey({ outcome: "indexed", chunks: 9 })).toBe("indexed||");
    expect(outcomeKey({ outcome: "failed", cause: "C", messageSha256: "h" })).toBe("failed|C|h");
  });
});

describe("document corpus lab: judging", () => {
  it("compares outcome and, for a failure, the cause", () => {
    expect(judge({ outcome: "indexed" }, { outcome: "indexed" })).toBe("as-expected");
    expect(judge({ outcome: "indexed" }, { outcome: "failed", cause: "C" })).toBe("finding");
    expect(judge({ outcome: "failed", cause: "A" }, { outcome: "failed", cause: "B" })).toBe(
      "finding",
    );
    expect(judge({ outcome: "failed", cause: "A" }, { outcome: "failed", cause: "A" })).toBe(
      "as-expected",
    );
    expect(judge({ outcome: "undecided" }, { outcome: "indexed" })).toBe("undecided");
  });

  it("finds open causes and the recovery code for an in-process failure", () => {
    expect(isClosedCause("DISCOVERY_FAILED:PARSER_FAILED")).toBe(true);
    expect(isClosedCause("MAJORITY_DOCUMENTS_FAILED")).toBe(true);
    expect(isClosedCause("DISCOVERY_FAILED:NOPE")).toBe(false);
    expect(isClosedCause(undefined)).toBe(false);
    expect(causeProblems({ outcome: "indexed" })).toEqual([]);
    expect(causeProblems({ outcome: "failed", cause: INTERRUPTED_CODE })).toEqual([
      "interrupted-code-for-in-process-failure",
    ]);
    expect(causeProblems({ outcome: "failed", cause: "something odd" })).toEqual([
      "cause-outside-closed-set",
    ]);
    expect(causeProblems({ outcome: "failed", cause: "PERSISTENCE_FAILED" })).toEqual([]);
  });
});

describe("document corpus lab: negative control damage", () => {
  it("cuts a PDF after its header", () => {
    const pdf = buildTextPdf(["hello"]);
    const cut = truncatePdf(pdf);
    expect(cut.length).toBe(PDF_KEEP_BYTES);
    expect(cut.subarray(0, 8).toString("latin1")).toBe("%PDF-1.4");
    expect(truncatePdf(Buffer.from("%PDF")).length).toBe(4);
  });

  it("removes every end-of-central-directory signature and refuses a non-ZIP", () => {
    const docx = buildDocx(["hello"]);
    const broken = breakZipCentralDirectory(docx);
    expect(broken.length).toBe(docx.length);
    expect(broken.includes(Buffer.from([0x50, 0x4b, 0x05, 0x06]))).toBe(false);
    const doubled = Buffer.concat([docx, docx]);
    expect(breakZipCentralDirectory(doubled).includes(Buffer.from([0x50, 0x4b, 0x05, 0x06]))).toBe(
      false,
    );
    expect(() => breakZipCentralDirectory(Buffer.from("plain"))).toThrow(/no ZIP/);
  });

  it("selects the first indexable PDF and Office file, or none", () => {
    const pdf = { id: "p", url: "https://x.test/p.pdf", expected: { outcome: "indexed" } };
    const failingPdf = {
      id: "q",
      url: "https://x.test/q.pdf",
      expected: { outcome: "failed", cause: "C" },
    };
    const xlsx = { id: "x", url: "https://x.test/x.xlsx", expected: { outcome: "indexed" } };
    const selected = selectControlEntries([failingPdf, pdf, xlsx]);
    expect(selected.map((control) => [control.entry.id, control.damage])).toEqual([
      ["p", "truncated-pdf-body"],
      ["x", "broken-zip-central-directory"],
    ]);
    expect(selectControlEntries([pdf])).toBeUndefined();
  });

  it("is red only when the damaged copy fails with the fixed cause", () => {
    expect(isRedAtRightPlace({ outcome: "failed", cause: NEGATIVE_CONTROL_CAUSE })).toBe(true);
    expect(isRedAtRightPlace({ outcome: "indexed" })).toBe(false);
    expect(isRedAtRightPlace({ outcome: "failed", cause: "DISCOVERY_FAILED:PARSER_FAILED" })).toBe(
      false,
    );
  });
});

function corpusOf(...entries) {
  return { digest: "d".repeat(64), documents: entries };
}

function entry(id, expected, properties = ["acroform"]) {
  return {
    id,
    url: `https://x.test/${id}.pdf`,
    sha256: id.padEnd(64, "0"),
    sizeBytes: 10,
    properties,
    expected,
  };
}

function record(observed, problems = []) {
  return { observed, problems, job: { durationMs: 5, peakRssBytes: 100 } };
}

function runOf({ records, unavailable = [], control = true, batch = {} }) {
  return {
    available: [...records.keys()].map((id) => records.get(id).entry),
    unavailable,
    records: new Map([...records].map(([id, value]) => [id, value.record])),
    allDocuments: {
      status: "succeeded",
      problems: [],
      differsFromSingle: [],
      counts: {},
      job: { durationMs: 1 },
      ...batch.all,
    },
    cancelResume: {
      status: "succeeded",
      problems: [],
      statusEqual: true,
      countsEqual: true,
      differsFromUninterrupted: [],
      cancelledAt: { settled: 1, corpus: 2, startedAfterCancel: 0, embeddingsAfterCancel: 0 },
      job: { durationMs: 2 },
      ...batch.cancel,
    },
    negativeControl: {
      ok: control,
      entries: [
        {
          id: "a",
          damage: "truncated-pdf-body",
          observed: { outcome: "failed", cause: NEGATIVE_CONTROL_CAUSE },
          problems: [],
          red: control,
        },
      ],
    },
  };
}

describe("document corpus lab: result", () => {
  const indexed = entry("a", { outcome: "indexed" });
  const failing = entry("b", { outcome: "failed", cause: "DISCOVERY_FAILED:PARSER_FAILED" }, [
    "encrypted-user-password",
  ]);
  const open = entry("c", { outcome: "undecided" }, ["xfa"]);

  it("exits 0 when every decided document is as expected, undecided ones reported apart", () => {
    const records = new Map([
      ["a", { entry: indexed, record: record({ outcome: "indexed" }) }],
      [
        "b",
        {
          entry: failing,
          record: record({ outcome: "failed", cause: "DISCOVERY_FAILED:PARSER_FAILED" }),
        },
      ],
      ["c", { entry: open, record: record({ outcome: "indexed" }) }],
    ]);
    const result = buildResult({
      corpus: corpusOf(indexed, failing, open),
      run: runOf({ records }),
      setup: { summary: "s" },
      runId: "r1",
    });
    expect(result.summary).toEqual({ "as-expected": 2, finding: 0, undecided: 1 });
    expect(result.exitCode).toBe(EXIT_OK);
    const markdown = toMarkdown(result);
    // Every document row names its public address, so a finding is listed with it.
    for (const row of result.documents) {
      expect(row.url).toMatch(/^https:\/\//);
      expect(markdown).toContain(`| ${row.id} | ${row.url} | `);
    }
    expect(markdown).toContain("| encrypted-user-password | 1 | 1 | 0 | 0 |");
    expect(markdown).toContain("| xfa | 1 | 0 | 0 | 1 |");
    expect(markdown).toContain("red at the right place");
    expect(markdown).toContain(
      "1 of 2 documents, then 0 documents and 0 embedding requests started after the cancel",
    );
    expect(markdown).not.toContain("| rotated-pages |");
  });

  it("exits 1 for a wrong cause, a broken invariant, an unavailable document or a batch difference", () => {
    const wrong = new Map([
      [
        "b",
        {
          entry: failing,
          record: record({ outcome: "failed", cause: "DISCOVERY_FAILED:MALFORMED_INPUT" }),
        },
      ],
    ]);
    expect(
      buildResult({
        corpus: corpusOf(failing),
        run: runOf({ records: wrong }),
        setup: { summary: "s" },
      }).exitCode,
    ).toBe(EXIT_FINDINGS);
    const broken = new Map([
      ["a", { entry: indexed, record: record({ outcome: "indexed" }, ["job-left-running"]) }],
    ]);
    expect(
      buildResult({
        corpus: corpusOf(indexed),
        run: runOf({ records: broken }),
        setup: { summary: "s" },
      }).documents[0].verdict,
    ).toBe("finding");
    const gone = runOf({
      records: new Map([["a", { entry: indexed, record: record({ outcome: "indexed" }) }]]),
      unavailable: [{ entry: failing, outcome: "not-available" }],
    });
    const goneResult = buildResult({
      corpus: corpusOf(indexed, failing),
      run: gone,
      setup: { summary: "s" },
    });
    expect(goneResult.documents.map((row) => row.id)).toEqual(["a", "b"]);
    expect(goneResult.exitCode).toBe(EXIT_FINDINGS);
    const ok = new Map([["a", { entry: indexed, record: record({ outcome: "indexed" }) }]]);
    for (const batch of [
      { all: { differsFromSingle: ["a"] } },
      { all: { problems: ["job-left-running"] } },
      { cancel: { countsEqual: false } },
      { cancel: { countsEqual: null } },
      { cancel: { differsFromUninterrupted: ["a"] } },
      { cancel: { problems: ["escaped-throw"] } },
    ]) {
      const result = buildResult({
        corpus: corpusOf(indexed),
        run: runOf({ records: ok, batch }),
        setup: { summary: "s" },
      });
      expect(result.exitCode).toBe(EXIT_FINDINGS);
      expect(result.batchFindings.length).toBe(1);
    }
  });

  it("exits 2 when the negative control is not red, and for a failed run", () => {
    const ok = new Map([["a", { entry: indexed, record: record({ outcome: "indexed" }) }]]);
    const result = buildResult({
      corpus: corpusOf(indexed),
      run: runOf({ records: ok, control: false }),
      setup: { summary: "s" },
    });
    expect(result.exitCode).toBe(EXIT_BENCH_FAILURE);
    expect(toMarkdown(result)).toContain("NOT red");
    // The voided run says so at the top and marks every table, like a failed run.
    const text = toMarkdown(result);
    expect(text).toContain(
      "Bench failure: negative control not red at the right place. This result does not count.",
    );
    expect(text).toContain("## Documents (not counted)");
    expect(text).toContain("## Property by result (not counted)");
    const healthy = buildResult({
      corpus: corpusOf(indexed),
      run: runOf({ records: ok }),
      setup: { summary: "s" },
    });
    expect(toMarkdown(healthy)).not.toContain("not counted)");
    const failed = failedResult({
      corpus: corpusOf(indexed),
      setup: { summary: "s" },
      reason: "the product is not built",
      runId: "r",
    });
    expect(failed.exitCode).toBe(EXIT_BENCH_FAILURE);
    expect(toMarkdown(failed)).toContain("Bench failure: the product is not built");
    expect(failedResult({ corpus: null, setup: {}, reason: "x" }).corpusDigest).toBeNull();
  });

  it("compares two runs on every field except durations, memory and the run id", () => {
    const ok = new Map([["a", { entry: indexed, record: record({ outcome: "indexed" }) }]]);
    const left = buildResult({
      corpus: corpusOf(indexed),
      run: runOf({ records: ok }),
      setup: { summary: "s" },
      runId: "one",
    });
    const slower = new Map([
      [
        "a",
        {
          entry: indexed,
          record: { ...record({ outcome: "indexed" }), job: { durationMs: 999, peakRssBytes: 1 } },
        },
      ],
    ]);
    const right = buildResult({
      corpus: corpusOf(indexed),
      run: runOf({ records: slower }),
      setup: { summary: "s" },
      runId: "two",
    });
    expect(compareResults(left, right)).toEqual([]);
    const changed = structuredClone(right);
    changed.documents[0].observed.outcome = "failed";
    expect(compareResults(left, changed)).toEqual(["documents.0.observed.outcome"]);
    // Where the cancel landed is deterministic, so a shift is a difference.
    const shifted = structuredClone(right);
    shifted.cancelResume.cancelledAt.settled = 2;
    expect(compareResults(left, shifted)).toEqual(["cancelResume.cancelledAt.settled"]);
    expect(compareResults(1, 2)).toEqual(["(root)"]);
    expect(stableProjection([{ durationMs: 1, a: 1 }])).toEqual([{ a: 1 }]);
  });
});

const PRODUCT_SRC = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "packages",
  "keiko-local-knowledge",
  "src",
);

function unionMembers(file, typeName) {
  // Without comments: one inside the union may hold the semicolon that would end it early.
  const text = readFileSync(join(PRODUCT_SRC, file), "utf8").replaceAll(/\/\/.*$/gmu, "");
  const start = text.indexOf(`export type ${typeName} =`);
  let body = text.slice(start, text.indexOf(";", start));
  // A union derived from a list, `(typeof LIST)[number]`, has its members in the list.
  const list = /\(typeof (\w+)\)\[number\]/u.exec(body)?.[1];
  if (list !== undefined) {
    const from = text.indexOf(`const ${list} = [`);
    body = text.slice(from, text.indexOf("]", from));
  }
  return [...body.matchAll(/"([A-Z_]+)"/g)].map((match) => match[1]);
}

function constantValue(file, pattern) {
  return readFileSync(join(PRODUCT_SRC, file), "utf8").match(pattern)?.[1];
}

describe("document corpus lab: the closed cause list follows the product", () => {
  it("contains every failure code the product's sources declare or emit", () => {
    const discovery = unionMembers("discovery/types.ts", "DiscoveryErrorCode");
    const indexing = unionMembers("indexing/types.ts", "IndexingErrorCode");
    expect(discovery.length).toBeGreaterThan(5);
    expect(indexing.length).toBeGreaterThan(5);
    const emitted = [
      constantValue("indexing/bounded-indexing.ts", /public readonly code = "([A-Z_]+)"/),
      constantValue("indexing/orchestrator.ts", /INDEXING_INTERNAL_ERROR_CODE = "([A-Z_]+)"/),
    ];
    expect(emitted).toEqual(["RESOURCE_POLICY_EXCEEDED", "INDEXING_INTERNAL_ERROR"]);
    const codes = [
      ...discovery.map((code) => `DISCOVERY_FAILED:${code}`),
      ...indexing,
      ...emitted,
      ...INDEXING_EMBEDDING_STOPPED_ERROR_CODES,
    ];
    expect(codes.filter((code) => !isClosedCause(code))).toEqual([]);
    // Both directions: a code the product drops must leave the lab's list too.
    expect(closedCauses()).toEqual([...new Set(codes)].sort());
  });
});
