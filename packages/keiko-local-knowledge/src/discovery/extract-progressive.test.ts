import { DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document";
import type { WorkspaceFs } from "@oscharko-dev/keiko-workspace";
import type {
  ChunkId,
  DocumentId,
  KnowledgeCapsuleId,
  KnowledgeSource,
  KnowledgeSourceId,
  LargeDocumentResourcePolicy,
} from "@oscharko-dev/keiko-contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createCapsule } from "../capsule-lifecycle.js";
import { insertChunkRow } from "../chunking/chunker-persist.js";
import { addSourceToCapsule } from "../source-lifecycle.js";
import { freshStore, sampleCapsuleInput } from "../_support.js";
import type { PdfDocumentLike, PdfTextContentChunk } from "../parsers/pdf-parser.js";
import { buildTextPdf } from "../parsers/parser-test-fixtures.js";
import {
  buildParserOptions,
  createDefaultParserRegistry,
  createProgressivePdfExtractor,
  syntheticProgressiveExtractor,
  type ProgressiveExtractionOptions,
  type ProgressiveExtractionWindow,
  type ProgressiveExtractor,
} from "../parsers/index.js";
import { readDocumentTextSpan } from "./persist.js";
import type { KnowledgeStore } from "../store.js";
import { extractDocument } from "./extract.js";
import { folderScope, memoryFs } from "./test-support.js";
import { documentIdFor, type ExtractionResult } from "./types.js";

const ROOT = "/srv/docs";

interface CountRow {
  readonly n: number;
}

function count(store: KnowledgeStore, table: string, documentId: DocumentId): number {
  const row = store._internal.db
    .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE capsule_id = :c AND document_id = :d`)
    .get({ c: "cap-prog", d: String(documentId) }) as unknown as CountRow;
  return row.n;
}

// Synthetic document laid out as `pageChars` ASCII letters per page, separated by "\n\n", matching
// the synthetic extractor's page-byte stride so window byte offsets align with the persisted text.
function syntheticDoc(totalPages: number, pageChars: number): string {
  const pages: string[] = [];
  for (let p = 1; p <= totalPages; p += 1) {
    let s = "";
    for (let k = 0; k < pageChars; k += 1) s += String.fromCharCode(0x41 + ((p + k) % 26));
    pages.push(s);
  }
  return pages.join("\n\n");
}

let store: KnowledgeStore;
let cleanup: () => void;
let source: KnowledgeSource;
const capsuleId = "cap-prog" as KnowledgeCapsuleId;

function countByteReads(fs: WorkspaceFs): {
  readonly fs: WorkspaceFs;
  readonly readFileBytes: () => number;
  readonly readFileRange: () => number;
} {
  let readFileBytesCount = 0;
  let readFileRangeCount = 0;
  return {
    fs: {
      ...fs,
      readFileBytes: async (
        absolutePath,
        maxBytes,
        hardLinkPolicy,
        expected,
      ): Promise<Uint8Array> => {
        readFileBytesCount += 1;
        if (fs.readFileBytes === undefined) throw new Error("readFileBytes unavailable");
        return fs.readFileBytes(absolutePath, maxBytes, hardLinkPolicy, expected);
      },
      readFileRange: async (
        absolutePath,
        startByte,
        length,
        hardLinkPolicy,
        expected,
      ): Promise<Uint8Array> => {
        readFileRangeCount += 1;
        if (fs.readFileRange === undefined) throw new Error("readFileRange unavailable");
        return fs.readFileRange(absolutePath, startByte, length, hardLinkPolicy, expected);
      },
    },
    readFileBytes: () => readFileBytesCount,
    readFileRange: () => readFileRangeCount,
  };
}

beforeEach(() => {
  const fresh = freshStore();
  store = fresh.store;
  cleanup = fresh.cleanup;
  createCapsule(store, sampleCapsuleInput({ id: capsuleId }));
  source = addSourceToCapsule(store, capsuleId, {
    id: "src-prog" as KnowledgeSourceId,
    displayName: "docs",
    tags: [],
    scope: folderScope(ROOT),
  });
});

afterEach(() => {
  cleanup();
});

function policy(overrides: Partial<LargeDocumentResourcePolicy> = {}): LargeDocumentResourcePolicy {
  return { ...DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY, largeFileThresholdBytes: 16, ...overrides };
}

function readPdfInWindows(
  content: Uint8Array,
  extractor = createProgressivePdfExtractor(),
  signal?: AbortSignal,
  resourcePolicy: Partial<LargeDocumentResourcePolicy> = {},
): Promise<ExtractionResult> {
  const relativePath = "report.pdf";
  return extractDocument(
    {
      fs: memoryFs(ROOT, [{ relativePath, content }]),
      store,
      parserRegistry: createDefaultParserRegistry(),
      progressiveExtractors: [extractor],
      largeDocumentPolicy: policy({ extractionWindowPages: 1, ...resourcePolicy }),
    },
    {
      capsuleId,
      source,
      file: { relativePath, sizeBytes: content.byteLength },
      parserOptions: buildParserOptions(signal === undefined ? {} : { signal }),
    },
  );
}

// A killed process leaves only what was durable: the read is abandoned after its first window,
// or before it delivers one.
async function readUntilProcessEnds(
  content: Uint8Array,
  ending: "after a window" | "before a window" = "after a window",
  base: ProgressiveExtractor = createProgressivePdfExtractor(),
  closing?: AbortController,
): Promise<string> {
  let ended: () => void = () => undefined;
  const processEnd = new Promise<string>((resolve) => {
    ended = (): void => {
      resolve("process ended");
    };
  });
  const dying: ProgressiveExtractor = {
    ...base,
    async *extractWindows(input, options): AsyncIterable<ProgressiveExtractionWindow> {
      for await (const window of base.extractWindows(input, options)) {
        if (ending === "after a window") yield window;
        closing?.abort();
        ended();
        await new Promise<never>(() => undefined);
      }
    },
  };
  const read = readPdfInWindows(content, dying, closing?.signal).then((result) =>
    result.outcome.kind === "failed" ? result.outcome.error.message : result.outcome.kind,
  );
  return Promise.race([read, processEnd]);
}

function throwingExtractor(): ProgressiveExtractor {
  return {
    ...createProgressivePdfExtractor(),
    // eslint-disable-next-line require-yield -- the reader fails before its first window
    async *extractWindows(): AsyncIterable<ProgressiveExtractionWindow> {
      await Promise.resolve();
      throw new Error("synthetic reader failure");
    },
  };
}

function abortingExtractor(controller: AbortController): ProgressiveExtractor {
  const base = createProgressivePdfExtractor();
  return {
    ...base,
    async *extractWindows(input, options): AsyncIterable<ProgressiveExtractionWindow> {
      for await (const window of base.extractWindows(input, options)) {
        yield window;
        controller.abort();
      }
    },
  };
}

describe("extractDocument — progressive large-document path", () => {
  it("keeps a readable PDF when the replacement exceeds its budget before accepting a window", async () => {
    const text = "Published text from the first PDF";
    const first = await readPdfInWindows(buildTextPdf([text]));
    const { id, contentHash } = first.outcome.document;
    const replacement = await readPdfInWindows(
      buildTextPdf(["This replacement exceeds the test text budget"]),
      undefined,
      undefined,
      { maxExtractedTextBytes: 4 },
    );

    expect(replacement.outcome).toMatchObject({ kind: "failed", document: { contentHash } });
    const { db, contentCipher } = store._internal;
    expect(readDocumentTextSpan(db, contentCipher, capsuleId, id, 0, text.length)).toBe(text);
  });

  it("stops reading a replacement that keeps ending the process", async () => {
    const first = await readPdfInWindows(buildTextPdf(["old one", "old two"]));
    const { id } = first.outcome.document;
    const next = buildTextPdf(Array.from({ length: 12 }, (_, page) => `new ${String(page)}`));
    const readings: string[] = [];
    for (let run = 0; run <= DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY.maxRetryCount + 1; run += 1) {
      readings.push(await readUntilProcessEnds(next));
    }

    expect(readings).toEqual([
      "process ended",
      "process ended",
      "process ended",
      "process ended",
      "large-document retry count exceeded the configured resource policy",
    ]);
    const { db, contentCipher } = store._internal;
    expect(readDocumentTextSpan(db, contentCipher, capsuleId, id, 0, 7)).toBe("old one");
  });

  // One rule for every large PDF: a process that ends during a read is counted against what was
  // read (bytes and reader). Above the limit those are not read again; anything else is.
  describe("the limit on reads that ended the process", () => {
    const LIMIT = DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY.maxRetryCount;
    const REFUSED = "large-document retry count exceeded the configured resource policy";
    const crashing = buildTextPdf(Array.from({ length: 12 }, (_, page) => `new ${String(page)}`));
    const other = buildTextPdf(["a different file"]);
    const published = (): Promise<ExtractionResult> =>
      readPdfInWindows(buildTextPdf(["old one", "old two"]));
    async function reachLimit(): Promise<void> {
      for (let run = 0; run <= LIMIT; run += 1) {
        expect(await readUntilProcessEnds(crashing)).toBe("process ended");
      }
      expect(await readUntilProcessEnds(crashing)).toBe(REFUSED);
    }

    it.each(["a new document", "a replacement"])(
      "keeps refusing %s once the limit is reached",
      async (kind) => {
        if (kind === "a replacement") await published();
        await reachLimit();

        expect(await readUntilProcessEnds(crashing)).toBe(REFUSED);
        expect(await readUntilProcessEnds(crashing)).toBe(REFUSED);
      },
    );

    it.each(["a new document", "a replacement"])(
      "reads %s again once the file changed",
      async (kind) => {
        if (kind === "a replacement") await published();
        await reachLimit();

        expect((await readPdfInWindows(other)).outcome.kind).toBe("persisted");
      },
    );

    it.each(["a new document", "a replacement"])(
      "reads %s again with a newer reader",
      async (kind) => {
        if (kind === "a replacement") await published();
        await reachLimit();
        const newer = { ...createProgressivePdfExtractor(), parserVersion: "next" };

        expect((await readPdfInWindows(crashing, newer)).outcome.kind).toBe("persisted");
      },
    );

    // Closing Keiko aborts the running read; the process may be gone before it has unwound.
    it.each(["a new document", "a replacement"])(
      "does not count a read of %s that closing Keiko aborted",
      async (kind) => {
        if (kind === "a replacement") await published();
        for (let run = 0; run <= LIMIT + 1; run += 1) {
          expect(
            await readUntilProcessEnds(
              crashing,
              "before a window",
              undefined,
              new AbortController(),
            ),
          ).toBe("process ended");
        }

        expect((await readPdfInWindows(crashing)).outcome.kind).toBe("persisted");
      },
    );

    it("ends the read, not the process, when the count cannot be written at abort", async () => {
      await readUntilProcessEnds(crashing);
      const controller = new AbortController();
      const failing: ProgressiveExtractor = {
        ...createProgressivePdfExtractor(),
        // eslint-disable-next-line require-yield -- the read is aborted before its first window
        async *extractWindows(): AsyncIterable<ProgressiveExtractionWindow> {
          await Promise.resolve();
          store._internal.db.exec(
            "CREATE TRIGGER full BEFORE INSERT ON parser_diagnostics " +
              "WHEN NEW.code = 'READ_STARTED' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
          );
          controller.abort();
        },
      };

      await expect(readPdfInWindows(crashing, failing, controller.signal)).rejects.toThrow(
        "disk full",
      );
      // The two starts counted so far survive the write that failed.
      store._internal.db.exec("DROP TRIGGER full");
      await readUntilProcessEnds(crashing);
      await readUntilProcessEnds(crashing);
      expect(await readUntilProcessEnds(crashing)).toBe(REFUSED);
    });

    it("counts a new document that ends the process before its first window", async () => {
      const readings: string[] = [];
      for (let run = 0; run <= LIMIT + 1; run += 1) {
        readings.push(await readUntilProcessEnds(crashing, "before a window"));
      }

      expect(readings).toEqual([...Array<string>(LIMIT + 1).fill("process ended"), REFUSED]);
    });

    it.each(["a new document", "a replacement"])(
      "keeps the count of %s across a pause",
      async (kind) => {
        if (kind === "a replacement") await published();
        await readUntilProcessEnds(crashing);
        await readUntilProcessEnds(crashing);
        const controller = new AbortController();
        await readPdfInWindows(crashing, abortingExtractor(controller), controller.signal);
        await readUntilProcessEnds(crashing);
        await readUntilProcessEnds(crashing);

        expect(await readUntilProcessEnds(crashing)).toBe(REFUSED);
      },
    );

    it.each(["a new document", "a replacement"])(
      "starts over once %s ended by itself",
      async (kind) => {
        if (kind === "a replacement") await published();
        await readUntilProcessEnds(crashing);
        await readUntilProcessEnds(crashing);
        await readPdfInWindows(crashing, throwingExtractor());

        await reachLimit();
      },
    );
  });

  it("does not count a paused replacement as one that ended the process", async () => {
    await readPdfInWindows(buildTextPdf(["old one", "old two"]));
    const next = buildTextPdf(["new one", "new two"]);
    for (let run = 0; run <= DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY.maxRetryCount + 1; run += 1) {
      const controller = new AbortController();
      const paused = await readPdfInWindows(next, abortingExtractor(controller), controller.signal);
      expect(paused.outcome).toMatchObject({ kind: "failed", error: { code: "CANCELLED" } });
    }

    expect((await readPdfInWindows(next)).outcome.kind).toBe("persisted");
  });

  it("commits a refused page with its cursor so a resumed read remains eligible for OCR", async () => {
    const content = buildTextPdf(["", "Published text on the second page"]);
    const controller = new AbortController();
    const { db } = store._internal;
    let restoredRecognition = false;
    let refusalWhileExtracting: unknown;
    const extractor = createProgressivePdfExtractor({
      ocr: {
        status: "available",
        ocrPage: () =>
          Promise.resolve(
            restoredRecognition
              ? { ok: true, text: "Recognized first page", confidence: 1 }
              : { ok: false, reason: "unsupported-input" },
          ),
      },
    });
    const interrupted: ProgressiveExtractor = {
      ...extractor,
      async *extractWindows(input, options): AsyncIterable<ProgressiveExtractionWindow> {
        for await (const window of extractor.extractWindows(input, options)) {
          yield window;
          // A process exit here leaves only what the window transaction made durable.
          refusalWhileExtracting = db
            .prepare(
              "SELECT d.code, c.page_cursor FROM parser_diagnostics d JOIN extraction_checkpoints c " +
                "ON c.capsule_id = d.capsule_id AND c.document_id = d.document_id WHERE d.page_number = 1",
            )
            .get();
          controller.abort();
        }
      },
    };

    await readPdfInWindows(content, interrupted, controller.signal);
    expect(refusalWhileExtracting).toEqual({ code: "OCR_INPUT_REFUSED", page_cursor: 1 });
    const resumed = await readPdfInWindows(content, extractor);
    expect(resumed.outcome.document.parser.parserVersion).toBe("3.refused");
    restoredRecognition = true;
    const recovered = await readPdfInWindows(content, extractor);
    expect(recovered.outcome.kind).toBe("persisted");
    expect(recovered.outcome.document.parser.parserVersion).toBe("3");
  });

  it("keeps stored text when a changed PDF loses its text layer and recognition refuses", async () => {
    const first = buildTextPdf(["Previous readable report details"]);
    const replacement = buildTextPdf(["", ""]);
    const initial = await readPdfInWindows(first);
    expect(initial.outcome.kind).toBe("persisted");
    const documentId = initial.outcome.document.id;
    const text = "Previous readable report details";
    const { db, contentCipher } = store._internal;
    const storedText = (): string | undefined =>
      readDocumentTextSpan(db, contentCipher, capsuleId, documentId, 0, text.length);
    expect(storedText()).toBe(text);

    for (const _retry of [0, 1]) {
      const refused = await readPdfInWindows(replacement);
      expect(refused.outcome.kind).toBe("failed");
      expect(refused.outcome.document.contentHash).toBe(initial.outcome.document.contentHash);
      expect(storedText()).toBe(text);
    }

    const replacementText = "Replacement report details";
    const readableReplacement = await readPdfInWindows(buildTextPdf([replacementText]));
    expect(readableReplacement.outcome.kind).toBe("persisted");
    expect(readableReplacement.outcome.document.contentHash).not.toBe(
      initial.outcome.document.contentHash,
    );
    expect(
      readDocumentTextSpan(db, contentCipher, capsuleId, documentId, 0, replacementText.length),
    ).toBe(replacementText);
  });

  it.each(["resolved", "rejected"] as const)(
    "keeps the previous PDF reading when a stopped recognizer %s",
    async (settlement) => {
      const text = "Previously published PDF text";
      const first = await readPdfInWindows(buildTextPdf([text]));
      const { id, contentHash } = first.outcome.document;
      const { db, contentCipher } = store._internal;
      const storedText = (): string | undefined =>
        readDocumentTextSpan(db, contentCipher, capsuleId, id, 0, text.length);
      const controller = new AbortController();
      let textDuringRecognition: string | undefined;
      let observedSignal: AbortSignal | undefined;
      const extractor = createProgressivePdfExtractor({
        ocr: {
          status: "available",
          ocrPage: ({ signal }) => {
            observedSignal = signal;
            textDuringRecognition = storedText();
            controller.abort();
            return settlement === "rejected"
              ? Promise.reject(new Error("synthetic abort"))
              : Promise.resolve({ ok: false, reason: "timeout" });
          },
        },
      });

      const cancelled = await readPdfInWindows(buildTextPdf([""]), extractor, controller.signal);

      expect(observedSignal).toBe(controller.signal);
      expect(cancelled.outcome).toMatchObject({ kind: "failed", error: { code: "CANCELLED" } });
      expect(textDuringRecognition).toBe(text);
      expect(storedText()).toBe(text);
      const state = db.prepare("SELECT status, content_hash FROM documents WHERE id = ?").get(id);
      expect(state).toMatchObject({ status: "extracted", content_hash: contentHash });
    },
  );

  it("extracts a large document in bounded windows with checkpoints and windowed text", async () => {
    const totalPages = 6;
    const pageChars = 8;
    const content = syntheticDoc(totalPages, pageChars);
    const counted = countByteReads(memoryFs(ROOT, [{ relativePath: "big.synthetic", content }]));
    const result = await extractDocument(
      {
        fs: counted.fs,
        store,
        parserRegistry: createDefaultParserRegistry(),
        largeDocumentPolicy: policy(),
        progressiveExtractors: [
          syntheticProgressiveExtractor({ totalPages, pageChars, pagesPerWindow: 2 }),
        ],
        largeDocumentJobId: "job-1",
      },
      { capsuleId, source, file: { relativePath: "big.synthetic", sizeBytes: content.length } },
    );

    expect(result.outcome.kind).toBe("persisted");
    expect(counted.readFileBytes()).toBe(0);
    expect(counted.readFileRange()).toBeGreaterThan(0);
    if (result.outcome.kind !== "persisted") return;
    expect(result.outcome.document.status).toBe("extracted");
    expect(result.outcome.document.parser.parserId).toBe("progressive-pdf");

    const documentId = result.outcome.document.id;
    // 6 pages / 2 per window = 3 windows; one parsed_unit per page.
    expect(count(store, "document_text_windows", documentId)).toBe(3);
    expect(count(store, "parsed_units", documentId)).toBe(totalPages);
    expect(count(store, "pages", documentId)).toBe(totalPages);
    // No single document_texts row — the text lives in bounded windows.
    expect(count(store, "document_texts", documentId)).toBe(0);

    const checkpoint = store._internal.db
      .prepare(
        "SELECT phase, coverage, source_content_hash FROM extraction_checkpoints WHERE capsule_id = :c AND document_id = :d",
      )
      .get({ c: capsuleId, d: String(documentId) }) as
      { phase: string; coverage: string; source_content_hash: string } | undefined;
    expect(checkpoint?.phase).toBe("extracted");
    expect(checkpoint?.coverage).toBe("complete");
    expect(checkpoint?.source_content_hash).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("fails progressive extraction when source hashing observes a short range read", async () => {
    const totalPages = 3;
    const pageChars = 8;
    const content = syntheticDoc(totalPages, pageChars);
    const baseFs = memoryFs(ROOT, [{ relativePath: "big.synthetic", content }]);
    const shortReadFs: WorkspaceFs = {
      ...baseFs,
      readFileRange: async (
        absolutePath,
        startByte,
        length,
        hardLinkPolicy,
        expected,
      ): Promise<Uint8Array> => {
        if (baseFs.readFileRange === undefined) throw new Error("readFileRange unavailable");
        const bytes = await baseFs.readFileRange(
          absolutePath,
          startByte,
          length,
          hardLinkPolicy,
          expected,
        );
        return bytes.subarray(0, Math.max(0, bytes.byteLength - 1));
      },
    };

    const result = await extractDocument(
      {
        fs: shortReadFs,
        store,
        parserRegistry: createDefaultParserRegistry(),
        largeDocumentPolicy: policy(),
        progressiveExtractors: [
          syntheticProgressiveExtractor({ totalPages, pageChars, pagesPerWindow: 2 }),
        ],
        largeDocumentJobId: "job-short-read",
      },
      { capsuleId, source, file: { relativePath: "big.synthetic", sizeBytes: content.length } },
    );

    expect(result.outcome.kind).toBe("failed");
    if (result.outcome.kind !== "failed") return;
    expect(result.outcome.error.code).toBe("READ_FAILED");
    expect(count(store, "pages", result.outcome.document.id)).toBe(0);
  });

  it("reads a page span back through the unified windowed reader", async () => {
    const content = syntheticDoc(4, 8);
    const fs = memoryFs(ROOT, [{ relativePath: "big.synthetic", content }]);
    const result = await extractDocument(
      {
        fs,
        store,
        parserRegistry: createDefaultParserRegistry(),
        largeDocumentPolicy: policy(),
        progressiveExtractors: [
          syntheticProgressiveExtractor({ totalPages: 4, pageChars: 8, pagesPerWindow: 2 }),
        ],
      },
      { capsuleId, source, file: { relativePath: "big.synthetic", sizeBytes: content.length } },
    );
    if (result.outcome.kind !== "persisted") throw new Error("expected persisted");
    const documentId = result.outcome.document.id;
    // page 3 starts at (3-1)*(8+2) = 20, spans 8 chars.
    expect(
      readDocumentTextSpan(
        store._internal.db,
        store._internal.contentCipher,
        capsuleId,
        documentId,
        20,
        28,
      ),
    ).toBe(content.slice(20, 28));
  });

  it("marks progressive documents with pages but no text as extracted-image", async () => {
    const content = "x".repeat(32);
    const fs = memoryFs(ROOT, [{ relativePath: "scan.synthetic", content }]);
    const imageOnlyExtractor: ProgressiveExtractor = {
      strategyId: "progressive-pdf",
      parserVersion: "image-only-test@1",
      matches: (input) => input.extension === "synthetic",
      extractWindows: async function* (
        _source,
        options: ProgressiveExtractionOptions,
      ): AsyncIterable<ProgressiveExtractionWindow> {
        await Promise.resolve();
        yield {
          windowIndex: 0,
          pages: [
            {
              documentId: options.documentId,
              pageNumber: 1,
              pageLabel: "1",
              characterStart: 0,
              characterEnd: 0,
            },
          ],
          units: [
            {
              kind: "page",
              documentId: options.documentId,
              pageNumber: 1,
              pageLabel: "1",
              characterStart: 0,
              characterEnd: 0,
            },
          ],
          text: "",
          characterStart: 0,
          objectCursor: 1,
          lastPageNumber: 1,
          diagnostics: [],
        };
      },
    };

    const result = await extractDocument(
      {
        fs,
        store,
        parserRegistry: createDefaultParserRegistry(),
        largeDocumentPolicy: policy(),
        progressiveExtractors: [imageOnlyExtractor],
      },
      { capsuleId, source, file: { relativePath: "scan.synthetic", sizeBytes: content.length } },
    );

    expect(result.outcome.kind).toBe("persisted");
    if (result.outcome.kind !== "persisted") return;
    expect(result.outcome.document.status).toBe("extracted-image");
    expect(count(store, "pages", result.outcome.document.id)).toBe(1);
    expect(count(store, "document_texts", result.outcome.document.id)).toBe(0);
  });

  it("re-running an extracted large document hits the unchanged fast-path", async () => {
    const content = syntheticDoc(4, 8);
    const fs = memoryFs(ROOT, [{ relativePath: "big.synthetic", content }]);
    const deps = {
      fs,
      store,
      parserRegistry: createDefaultParserRegistry(),
      largeDocumentPolicy: policy(),
      progressiveExtractors: [
        syntheticProgressiveExtractor({ totalPages: 4, pageChars: 8, pagesPerWindow: 2 }),
      ],
    };
    const params = {
      capsuleId,
      source,
      file: { relativePath: "big.synthetic", sizeBytes: content.length },
    };
    await extractDocument(deps, params);
    const second = await extractDocument(deps, params);
    expect(second.outcome.kind).toBe("skipped");
  });

  it("rejects an oversized file before reading bytes", async () => {
    const content = syntheticDoc(4, 8);
    const counted = countByteReads(memoryFs(ROOT, [{ relativePath: "big.synthetic", content }]));
    const result = await extractDocument(
      {
        fs: counted.fs,
        store,
        parserRegistry: createDefaultParserRegistry(),
        largeDocumentPolicy: policy({ maxRawFileBytes: 4, largeFileThresholdBytes: 4 }),
        progressiveExtractors: [
          syntheticProgressiveExtractor({ totalPages: 4, pageChars: 8, pagesPerWindow: 2 }),
        ],
      },
      {
        capsuleId,
        source,
        file: { relativePath: "big.synthetic", sizeBytes: content.length },
        parserOptions: buildParserOptions({ maxBytes: 4 }),
      },
    );
    expect(result.outcome.kind).toBe("failed");
    if (result.outcome.kind === "failed") {
      expect(result.outcome.error.code).toBe("OVERSIZED_FILE");
    }
    expect(counted.readFileBytes()).toBe(0);
    expect(counted.readFileRange()).toBe(0);
  });

  it("emits a stable CONVERTER_UNAVAILABLE diagnostic for legacy .doc files", async () => {
    const fs = memoryFs(ROOT, [{ relativePath: "old.doc", content: "legacy binary bytes" }]);
    const result = await extractDocument(
      { fs, store, parserRegistry: createDefaultParserRegistry() },
      { capsuleId, source, file: { relativePath: "old.doc", sizeBytes: 19 } },
    );
    expect(result.diagnostics.some((d) => d.code === "CONVERTER_UNAVAILABLE")).toBe(true);
    const documentId = documentIdFor({ capsuleId, sourceId: source.id, relativePath: "old.doc" });
    const row = store._internal.db
      .prepare(
        "SELECT COUNT(*) AS n FROM parser_diagnostics WHERE capsule_id = :c AND document_id = :d AND code = 'CONVERTER_UNAVAILABLE'",
      )
      .get({ c: capsuleId, d: String(documentId) }) as unknown as CountRow;
    expect(row.n).toBe(1);
  });
});

// A self-contained extractor that aborts the controller before the second window so the driver
// reports a deterministic cancellation with the first window already persisted.
function makeWindow(
  documentId: DocumentId,
  index: number,
  page: number,
  text: string,
): ProgressiveExtractionWindow {
  const start = index * (text.length + 2);
  return {
    windowIndex: index,
    pages: [
      {
        documentId,
        pageNumber: page,
        pageLabel: String(page),
        characterStart: start,
        characterEnd: start + text.length,
      },
    ],
    units: [
      {
        kind: "page",
        documentId,
        pageNumber: page,
        pageLabel: String(page),
        characterStart: start,
        characterEnd: start + text.length,
      },
    ],
    text: index === 0 ? text : `\n\n${text}`,
    characterStart: start,
    objectCursor: page,
    lastPageNumber: page,
    diagnostics: [],
  };
}

function cancellingExtractor(
  controller: AbortController,
  firstText = "AAAAAAAA",
  parserVersion = "cancel-test@1",
): ProgressiveExtractor {
  return {
    strategyId: "progressive-pdf",
    parserVersion,
    matches: (input) => input.extension === "synthetic",
    extractWindows: async function* (
      _source,
      options: ProgressiveExtractionOptions,
    ): AsyncIterable<ProgressiveExtractionWindow> {
      await Promise.resolve();
      yield makeWindow(options.documentId, 0, 1, firstText);
      controller.abort();
      yield makeWindow(options.documentId, 1, 2, "BBBBBBBB");
    },
  };
}

describe("extractDocument — a progressive extractor that throws", () => {
  // The words of a path are no proof: only the PDF engine's own error class names a password.
  it.each([
    ["EACCES: permission denied, open '/srv/passwords/h.pdf'", "Error", "PARSER_FAILED"],
    ["No password given", "PasswordException", "ENCRYPTED_DOCUMENT"],
  ])("classifies %s (%s) as %s", async (message, name, code) => {
    const content = syntheticDoc(2, 8);
    const failing: ProgressiveExtractor = {
      ...cancellingExtractor(new AbortController()),
      // eslint-disable-next-line require-yield -- the extractor fails before its first window
      extractWindows: async function* (): AsyncIterable<ProgressiveExtractionWindow> {
        await Promise.resolve();
        throw Object.assign(new Error(message), { name });
      },
    };
    const result = await extractDocument(
      {
        fs: memoryFs(ROOT, [{ relativePath: "big.synthetic", content }]),
        store,
        parserRegistry: createDefaultParserRegistry(),
        largeDocumentPolicy: policy(),
        progressiveExtractors: [failing],
      },
      {
        capsuleId,
        source,
        file: { relativePath: "big.synthetic", sizeBytes: content.length },
      },
    );
    expect(result.outcome).toMatchObject({ kind: "failed", error: { code } });
  });
});

describe("extractDocument — progressive cancellation", () => {
  it("persists partial progress and records a cancelled checkpoint", async () => {
    const content = syntheticDoc(2, 8);
    const fs = memoryFs(ROOT, [{ relativePath: "big.synthetic", content }]);
    const controller = new AbortController();
    const result = await extractDocument(
      {
        fs,
        store,
        parserRegistry: createDefaultParserRegistry(),
        largeDocumentPolicy: policy(),
        progressiveExtractors: [cancellingExtractor(controller)],
      },
      {
        capsuleId,
        source,
        file: { relativePath: "big.synthetic", sizeBytes: content.length },
        parserOptions: buildParserOptions({ signal: controller.signal }),
      },
    );
    expect(result.outcome.kind).toBe("failed");
    const documentId = documentIdFor({
      capsuleId,
      sourceId: source.id,
      relativePath: "big.synthetic",
    });
    // First window persisted before cancellation.
    expect(count(store, "document_text_windows", documentId)).toBe(1);
    const checkpoint = store._internal.db
      .prepare(
        "SELECT phase FROM extraction_checkpoints WHERE capsule_id = :c AND document_id = :d",
      )
      .get({ c: capsuleId, d: String(documentId) }) as { phase: string } | undefined;
    expect(checkpoint?.phase).toBe("cancelled");
  });

  it("resumes a compatible extraction checkpoint without duplicating windows or pages", async () => {
    const content = syntheticDoc(2, 8);
    const fs = memoryFs(ROOT, [{ relativePath: "big.synthetic", content }]);
    const parserVersion = "resume-test@1";
    const controller = new AbortController();
    const params = {
      capsuleId,
      source,
      file: { relativePath: "big.synthetic", sizeBytes: content.length },
    };
    await extractDocument(
      {
        fs,
        store,
        parserRegistry: createDefaultParserRegistry(),
        largeDocumentPolicy: policy(),
        progressiveExtractors: [
          cancellingExtractor(controller, content.slice(0, 8), parserVersion),
        ],
      },
      { ...params, parserOptions: buildParserOptions({ signal: controller.signal }) },
    );

    const resumed = await extractDocument(
      {
        fs,
        store,
        parserRegistry: createDefaultParserRegistry(),
        largeDocumentPolicy: policy(),
        progressiveExtractors: [
          syntheticProgressiveExtractor(
            { totalPages: 2, pageChars: 8, pagesPerWindow: 1 },
            parserVersion,
          ),
        ],
      },
      params,
    );
    expect(resumed.outcome.kind).toBe("persisted");
    const documentId = documentIdFor({
      capsuleId,
      sourceId: source.id,
      relativePath: "big.synthetic",
    });
    expect(count(store, "document_text_windows", documentId)).toBe(2);
    expect(count(store, "pages", documentId)).toBe(2);
    const checkpoint = store._internal.db
      .prepare(
        "SELECT phase, page_cursor, retry_count FROM extraction_checkpoints WHERE capsule_id = :c AND document_id = :d",
      )
      .get({ c: capsuleId, d: String(documentId) }) as
      { phase: string; page_cursor: number; retry_count: number } | undefined;
    // A paused run resumes without spending a retry; only a run that stopped mid-window does.
    expect(checkpoint).toMatchObject({ phase: "extracted", page_cursor: 2, retry_count: 0 });
  });

  // The first page carries a warning and, from an earlier run, a passage: the warning still holds,
  // the passage was cut before the second page was read.
  it("keeps page warnings and drops passages cut too early when it resumes", async () => {
    const content = syntheticDoc(2, 8);
    const parserVersion = "resume-warnings@1";
    const documentId = documentIdFor({
      capsuleId,
      sourceId: source.id,
      relativePath: "big.synthetic",
    });
    const controller = new AbortController();
    const paused = cancellingExtractor(controller, content.slice(0, 8), parserVersion);
    const warning = { documentId, severity: "warning", code: "PAGE_TEST", message: "x" } as const;
    const extract = (extractor: ProgressiveExtractor, signal?: AbortSignal): Promise<unknown> =>
      extractDocument(
        {
          fs: memoryFs(ROOT, [{ relativePath: "big.synthetic", content }]),
          store,
          parserRegistry: createDefaultParserRegistry(),
          largeDocumentPolicy: policy(),
          progressiveExtractors: [extractor],
        },
        {
          capsuleId,
          source,
          file: { relativePath: "big.synthetic", sizeBytes: content.length },
          ...(signal === undefined ? {} : { parserOptions: buildParserOptions({ signal }) }),
        },
      );
    await extract(
      {
        ...paused,
        extractWindows: async function* (...args): AsyncIterable<ProgressiveExtractionWindow> {
          for await (const window of paused.extractWindows(...args)) {
            yield { ...window, diagnostics: [{ ...warning, pageNumber: 1 }] };
          }
        },
      },
      controller.signal,
    );
    const unit = store._internal.db
      .prepare("SELECT id FROM parsed_units WHERE document_id = :d LIMIT 1")
      .get({ d: String(documentId) }) as { readonly id: string };
    insertChunkRow(store._internal.db, {
      id: "early" as ChunkId,
      capsuleId,
      sourceId: source.id,
      documentId,
      parsedUnitId: unit.id,
      orderIndex: 0,
      tokenCount: 2,
      safeExcerptHash: "0".repeat(64),
      chunkingStrategyVersion: "v",
      characterStart: 0,
      characterEnd: 8,
    });
    await extract(
      syntheticProgressiveExtractor(
        { totalPages: 2, pageChars: 8, pagesPerWindow: 1 },
        parserVersion,
      ),
    );

    expect(count(store, "document_text_windows", documentId)).toBe(2);
    expect(count(store, "chunks", documentId)).toBe(0);
    const warnings = store._internal.db
      .prepare("SELECT page_number AS page FROM parser_diagnostics WHERE code = 'PAGE_TEST'")
      .all();
    expect(warnings).toEqual([{ page: 1 }]);
  });

  async function pauseThenResume(
    phase: "cancelled" | "extracting",
    retryCount: number,
  ): Promise<{ readonly kind: string; readonly retry: number | undefined }> {
    const content = syntheticDoc(2, 8);
    const fs = memoryFs(ROOT, [{ relativePath: "big.synthetic", content }]);
    const parserVersion = "pause-test@1";
    const controller = new AbortController();
    const params = {
      capsuleId,
      source,
      file: { relativePath: "big.synthetic", sizeBytes: content.length },
    };
    const deps = { fs, store, parserRegistry: createDefaultParserRegistry() };
    await extractDocument(
      {
        ...deps,
        largeDocumentPolicy: policy({ maxRetryCount: 3 }),
        progressiveExtractors: [
          cancellingExtractor(controller, content.slice(0, 8), parserVersion),
        ],
      },
      { ...params, parserOptions: buildParserOptions({ signal: controller.signal }) },
    );
    const documentId = documentIdFor({
      capsuleId,
      sourceId: source.id,
      relativePath: "big.synthetic",
    });
    store._internal.db
      .prepare(
        "UPDATE extraction_checkpoints SET phase = :p, retry_count = :r WHERE capsule_id = :c AND document_id = :d",
      )
      .run({ p: phase, r: retryCount, c: capsuleId, d: String(documentId) });
    const resumed = await extractDocument(
      {
        ...deps,
        largeDocumentPolicy: policy({ maxRetryCount: 3 }),
        progressiveExtractors: [
          syntheticProgressiveExtractor(
            { totalPages: 2, pageChars: 8, pagesPerWindow: 1 },
            parserVersion,
          ),
        ],
      },
      params,
    );
    const row = store._internal.db
      .prepare(
        "SELECT retry_count FROM extraction_checkpoints WHERE capsule_id = :c AND document_id = :d",
      )
      .get({ c: capsuleId, d: String(documentId) }) as { retry_count: number } | undefined;
    return { kind: resumed.outcome.kind, retry: row?.retry_count };
  }

  // A person paused a 146 MB report a fourth time and it ended as "failed": every pause had spent
  // one of the three retries meant for a reader that crashes.
  it("resumes a document paused more often than the retry bound allows", async () => {
    await expect(pauseThenResume("cancelled", 3)).resolves.toEqual({ kind: "persisted", retry: 3 });
  });

  it("still ends a document whose reader stopped mid-window more often than the bound", async () => {
    const result = await pauseThenResume("extracting", 3);
    expect(result.kind).toBe("failed");
    expect(result.retry).toBe(4);
  });
});

describe("extractDocument — a PDF resumed from its checkpoint", () => {
  const FILE = "manual.synthetic";

  function item(str: string, y: number): PdfTextContentChunk["items"][number] {
    return { str, transform: [10, 0, 0, 10, 50, y], width: str.length * 5, height: 10 };
  }

  // The review's document: a header on pages 1 to 3 and 7, four body lines on every page.
  function returningHeaderDoc(): PdfDocumentLike {
    return {
      numPages: 7,
      getPage: (pageNumber: number) =>
        Promise.resolve({
          streamTextContent: () =>
            new ReadableStream<PdfTextContentChunk>({
              start(controller): void {
                const body = [700, 685, 670, 655].map((y) =>
                  item(`Page ${String(pageNumber)} line ${String(y)}`, y),
                );
                const shown = pageNumber <= 3 || pageNumber === 7;
                controller.enqueue({
                  items: [...(shown ? [item("Manual header", 780)] : []), ...body],
                });
                controller.close();
              },
            }),
        }),
    };
  }

  function pdfExtractor(): ProgressiveExtractor {
    return {
      ...createProgressivePdfExtractor({
        loadDocument: () => Promise.resolve(returningHeaderDoc()),
      }),
      matches: (input) => input.extension === "synthetic",
    };
  }

  // Ends the run once `windows` windows are persisted, as a stopped job does.
  function interruptedAfter(windows: number, controller: AbortController): ProgressiveExtractor {
    const inner = pdfExtractor();
    return {
      ...inner,
      extractWindows: async function* (
        sourceBytes,
        options,
      ): AsyncIterable<ProgressiveExtractionWindow> {
        for await (const window of inner.extractWindows(sourceBytes, options)) {
          yield window;
          if (window.windowIndex === windows - 1) controller.abort();
        }
      },
    };
  }

  function threePagesAtATime(): LargeDocumentResourcePolicy {
    return { ...policy(), extractionWindowPages: 3 };
  }

  async function extractWith(
    relativePath: string,
    extractor: ProgressiveExtractor,
    signal?: AbortSignal,
  ): Promise<ExtractionResult> {
    const content = syntheticDoc(2, 8);
    return extractDocument(
      {
        fs: memoryFs(ROOT, [{ relativePath, content }]),
        store,
        parserRegistry: createDefaultParserRegistry(),
        largeDocumentPolicy: threePagesAtATime(),
        progressiveExtractors: [extractor],
      },
      {
        capsuleId,
        source,
        file: { relativePath, sizeBytes: content.length },
        ...(signal === undefined ? {} : { parserOptions: buildParserOptions({ signal }) }),
      },
    );
  }

  function idOf(relativePath: string): DocumentId {
    return documentIdFor({ capsuleId, sourceId: source.id, relativePath });
  }

  function storedText(documentId: DocumentId): string {
    const db = store._internal.db;
    return (
      readDocumentTextSpan(db, store._internal.contentCipher, capsuleId, documentId, 0, 100_000) ??
      ""
    );
  }

  function storedPages(documentId: DocumentId): unknown {
    return store._internal.db
      .prepare(
        "SELECT page_number, character_start, character_end FROM pages " +
          "WHERE capsule_id = :c AND document_id = :d ORDER BY page_number",
      )
      .all({ c: capsuleId, d: String(documentId) });
  }

  function checkpointRow(documentId: DocumentId): {
    readonly page_cursor: number;
    readonly object_cursor: number;
    readonly extracted_text_bytes: number;
    readonly retry_count: number;
    readonly learned_furniture_json: string;
  } {
    return store._internal.db
      .prepare(
        "SELECT page_cursor, object_cursor, extracted_text_bytes, retry_count, " +
          "learned_furniture_json FROM extraction_checkpoints " +
          "WHERE capsule_id = :c AND document_id = :d",
      )
      .get({ c: capsuleId, d: String(documentId) }) as never;
  }

  it("stores the same text and page spans as a continuous run", async () => {
    await extractWith("continuous.synthetic", pdfExtractor());
    const controller = new AbortController();
    await extractWith(FILE, interruptedAfter(2, controller), controller.signal);
    const resumed = await extractWith(FILE, pdfExtractor());

    expect(resumed.outcome.kind).toBe("persisted");
    const whole = idOf("continuous.synthetic");
    const stopped = idOf(FILE);
    expect(storedText(whole)).not.toContain("Manual header");
    expect(storedText(stopped)).toBe(storedText(whole));
    expect(storedPages(stopped)).toEqual(storedPages(whole));
    const { retry_count: retries, ...state } = checkpointRow(stopped);
    const { retry_count: noRetries, ...wholeState } = checkpointRow(whole);
    // The interruption was a cancel (a pause), which spends no retry; a crash still does (see
    // "still ends a document whose reader stopped mid-window more often than the bound").
    expect(retries).toBe(0);
    expect(noRetries).toBe(0);
    expect(state).toEqual(wholeState);
  });

  it("keeps the checkpoint free of document text", async () => {
    const controller = new AbortController();
    await extractWith(FILE, interruptedAfter(1, controller), controller.signal);
    const stored = checkpointRow(idOf(FILE)).learned_furniture_json;

    expect(JSON.parse(stored)).not.toEqual([]);
    expect(stored).not.toContain("Manual");
  });

  it("stores the real page count with the checkpoint, from the first window on and after a resume", async () => {
    const totalPagesOf = (documentId: DocumentId): unknown =>
      (
        store._internal.db
          .prepare(
            "SELECT total_pages FROM extraction_checkpoints WHERE capsule_id = :c AND document_id = :d",
          )
          .get({ c: capsuleId, d: String(documentId) }) as { readonly total_pages: unknown }
      ).total_pages;
    const controller = new AbortController();
    await extractWith(FILE, interruptedAfter(1, controller), controller.signal);
    expect(checkpointRow(idOf(FILE)).page_cursor).toBe(3);
    expect(totalPagesOf(idOf(FILE))).toBe(7);

    await extractWith(FILE, pdfExtractor());
    expect(totalPagesOf(idOf(FILE))).toBe(7);
  });

  it("leaves the page count unknown for an extractor that does not report it", async () => {
    await extractWith("count-free.synthetic", {
      ...pdfExtractor(),
      extractWindows: async function* (sourceBytes, options) {
        for await (const window of pdfExtractor().extractWindows(sourceBytes, options)) {
          const { totalPages: _dropped, ...rest } = window;
          yield rest;
        }
      },
    });
    const row = store._internal.db
      .prepare("SELECT total_pages FROM extraction_checkpoints WHERE document_id = :d")
      .get({ d: String(idOf("count-free.synthetic")) }) as { readonly total_pages: unknown };
    expect(row.total_pages).toBeNull();
  });

  it("starts over when what it learned cannot be read", async () => {
    await extractWith("continuous.synthetic", pdfExtractor());
    const controller = new AbortController();
    await extractWith(FILE, interruptedAfter(2, controller), controller.signal);
    store._internal.db
      .prepare(
        "UPDATE extraction_checkpoints SET learned_furniture_json = '[1]' WHERE document_id = :d",
      )
      .run({ d: String(idOf(FILE)) });
    const restarted = await extractWith(FILE, pdfExtractor());

    expect(restarted.outcome.kind).toBe("persisted");
    expect(restarted.diagnostics.map((diagnostic) => diagnostic.message).join(" ")).toContain(
      "learned-state",
    );
    expect(checkpointRow(idOf(FILE)).retry_count).toBe(0);
    expect(storedText(idOf(FILE))).toBe(storedText(idOf("continuous.synthetic")));
  });
});
