import type { KnowledgeCapsuleId, KnowledgeSourceId } from "@oscharko-dev/keiko-contracts";
import { DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document";
import { standardPodModelUsePolicy } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DEFAULT_EMBEDDING, freshStore, sampleCapsuleInput } from "../_support.js";
import { createCapsule } from "../capsule-lifecycle.js";
import { extractDocument } from "../discovery/extract.js";
import { folderScope, memoryFs } from "../discovery/test-support.js";
import { createDefaultParserRegistry, createProgressivePdfExtractor } from "../parsers/index.js";
import type { OcrAdapter, OcrPageResult } from "../parsers/ocr/types.js";
import { buildTextPdf } from "../parsers/parser-test-fixtures.js";
import { addSourceToCapsule } from "../source-lifecycle.js";
import type { KnowledgeLogEvent, KnowledgeLogSink } from "../knowledge-log.js";
import { happyAdapter } from "./_support.js";
import { runIndexingJob } from "./orchestrator.js";
import type { IndexingEvent } from "./types.js";

const ROOT = "/srv/scans";
const CAPSULE = "cap-scans" as KnowledgeCapsuleId;
const OLD_TEXT = "Minutes of the board meeting";
const NEW_TEXT = "Corrected minutes of the board meeting";
// Image-only pages: the PDF text layer is empty, so the text comes from OCR.
const SCAN_V1 = buildTextPdf([""]);
const SCAN_V2 = buildTextPdf(["", ""]);

const PICTURE_V1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1]);
const PICTURE_V2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 2]);
const REFUSALS = ["engine-error", "timeout", "unsupported-input"] as const;

let answers: (page: number) => OcrPageResult;
const ocr: OcrAdapter = {
  kind: "ocr",
  ocrPage: ({ pageNumber }) => Promise.resolve(answers(pageNumber)),
};
function reads(text: string): OcrPageResult {
  return { ok: true, text, confidence: 1 };
}

let store: ReturnType<typeof freshStore>["store"];
let cleanup: () => void;
let source: ReturnType<typeof addSourceToCapsule>;

beforeEach(() => {
  ({ store, cleanup } = freshStore());
  createCapsule(
    store,
    sampleCapsuleInput({
      id: CAPSULE,
      embeddingModelIdentity: DEFAULT_EMBEDDING,
      modelUsePolicy: standardPodModelUsePolicy(),
    }),
  );
  source = addSourceToCapsule(store, CAPSULE, {
    id: "source-scans" as KnowledgeSourceId,
    displayName: "scans",
    tags: [],
    scope: folderScope(ROOT),
  });
});

afterEach(() => {
  cleanup();
});

async function run(
  content: Uint8Array,
  name = "minutes.pdf",
  logSink?: KnowledgeLogSink,
  signal?: AbortSignal,
  embeddingAdapter = happyAdapter(),
  progressive = false,
): Promise<readonly IndexingEvent[]> {
  const events: IndexingEvent[] = [];
  const job = runIndexingJob({
    capsuleId: CAPSULE,
    store,
    parserRegistry: createDefaultParserRegistry({ ocrAdapter: ocr }),
    workspaceFs: memoryFs(ROOT, [{ relativePath: name, content }]),
    embeddingAdapter,
    ...(progressive
      ? {
          largeDocumentPolicy: {
            ...DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY,
            largeFileThresholdBytes: 1,
          },
          progressiveExtractors: [
            createProgressivePdfExtractor({
              ocr: { status: "available", ocrPage: ocr.ocrPage },
            }),
          ],
        }
      : {}),
    ...(logSink === undefined ? {} : { logSink }),
    ...(signal === undefined ? {} : { signal }),
  });
  for await (const event of job) events.push(event);
  return events;
}

interface Row {
  readonly status: string;
  readonly parser_version: string;
  readonly content_hash: string;
}

function documentRow(): Row {
  return store._internal.db
    .prepare("SELECT status, parser_version, content_hash FROM documents")
    .get() as unknown as Row;
}

function passages(): string {
  const rows = store._internal.db
    .prepare("SELECT normalized_text AS text FROM document_texts")
    .all() as unknown as readonly {
    text: unknown;
  }[];
  const vectors = store._internal.db.prepare("SELECT COUNT(*) AS n FROM vectors").get() as {
    n: number;
  };
  return vectors.n === 0 ? "" : rows.map((row) => JSON.stringify(row.text)).join(" ");
}

describe("a changed scan while text recognition refuses", () => {
  it.each(REFUSALS)("keeps the previous text on %s and reads the file again", async (reason) => {
    answers = (): OcrPageResult => reads(OLD_TEXT);
    await run(SCAN_V1);
    const before = passages();
    expect(before).not.toBe("");

    answers = (): OcrPageResult => ({ ok: false, reason });
    const events = await run(SCAN_V2);

    expect(events.some((event) => event.kind === "document-failed")).toBe(true);
    expect(passages()).toBe(before);
    expect(documentRow().status).toBe("failed");

    answers = (): OcrPageResult => reads(NEW_TEXT);
    await run(SCAN_V2);
    expect(documentRow().status).toBe("extracted");
    expect(passages()).toContain(NEW_TEXT);
  });

  it.each(REFUSALS)("records %s as the reason in the activity log", async (reason) => {
    const lines: KnowledgeLogEvent[] = [];
    answers = (): OcrPageResult => reads(OLD_TEXT);
    await run(SCAN_V1);

    answers = (): OcrPageResult => ({ ok: false, reason });
    await run(SCAN_V2, "minutes.pdf", { write: (line) => void lines.push(line) });

    const failed = lines.find((line) => line.op === "indexing.document.extraction-failed");
    expect(failed?.extra).toMatchObject({
      recognitionRefusal: reason,
      failureKind: reason === "timeout" ? "PARSER_TIMEOUT" : "PARSER_FAILED",
    });
    expect(failed?.correlationId).toBeDefined();
    expect(lines.some((line) => line.op === "indexing.document.restored")).toBe(true);
    expect(JSON.stringify(lines)).not.toContain("board meeting");
  });

  it("keeps the whole previous version when only one page is refused", async () => {
    answers = (): OcrPageResult => reads(OLD_TEXT);
    await run(SCAN_V1);
    const before = passages();

    answers = (page): OcrPageResult =>
      page === 1 ? reads(NEW_TEXT) : { ok: false, reason: "engine-error" };
    await run(SCAN_V2);

    expect(passages()).toBe(before);
    expect(documentRow().status).toBe("failed");
  });

  it.each(["engine-error", "timeout"] as const)(
    "reports a first read as failed on %s and reads it again later",
    async (reason) => {
      answers = (): OcrPageResult => ({ ok: false, reason });
      await run(SCAN_V1);
      expect(documentRow().status).toBe("failed");

      answers = (): OcrPageResult => reads(OLD_TEXT);
      await run(SCAN_V1);
      expect(documentRow().status).toBe("extracted");
      expect(passages()).not.toBe("");
    },
  );

  it("keeps recognised text when no engine is configured for the changed scan", async () => {
    answers = (): OcrPageResult => reads(OLD_TEXT);
    await run(SCAN_V1);
    const before = passages();

    answers = (): OcrPageResult => ({ ok: false, reason: "ocr-not-configured" });
    await run(SCAN_V2);

    expect(passages()).toBe(before);
    expect(documentRow().status).toBe("failed");
  });

  it("calls a scan unsupported when no engine is configured and nothing was read", async () => {
    answers = (): OcrPageResult => ({ ok: false, reason: "ocr-not-configured" });
    await run(SCAN_V1);
    await run(SCAN_V2);
    expect(documentRow().status).toBe("unsupported");
  });

  it("keeps a recognised picture when the engine refuses the changed one", async () => {
    answers = (): OcrPageResult => reads(OLD_TEXT);
    await run(PICTURE_V1, "board.png");
    const before = passages();

    answers = (): OcrPageResult => ({ ok: false, reason: "engine-error" });
    await run(PICTURE_V2, "board.png");

    expect(before).not.toBe("");
    expect(passages()).toBe(before);
  });

  // What Tesseract answers for a PDF, always: nothing to report as a failure, and nothing final.
  it("calls a scan the engine cannot take unsupported and reads it once it can", async () => {
    answers = (): OcrPageResult => ({ ok: false, reason: "unsupported-input" });
    const events = await run(SCAN_V1);
    expect(events.some((event) => event.kind === "document-failed")).toBe(false);
    expect(documentRow()).toMatchObject({ status: "unsupported", parser_version: "3.refused" });

    answers = (): OcrPageResult => reads(OLD_TEXT);
    await run(SCAN_V1);
    expect(documentRow()).toMatchObject({ status: "extracted", parser_version: "3" });
  });

  it.each(["unsupported-input", "ocr-not-configured", "engine-error", "timeout"] as const)(
    "keeps the previous PDF reading when recognition of the changed PDF refuses (%s)",
    async (reason) => {
      answers = (): OcrPageResult => reads("");
      await run(buildTextPdf([OLD_TEXT]));
      expect(passages()).toContain(OLD_TEXT);
      const { content_hash: previousHash } = documentRow();

      answers = (): OcrPageResult => ({ ok: false, reason });
      await run(SCAN_V1);

      expect(passages()).toContain(OLD_TEXT);
      expect(documentRow()).toMatchObject({ status: "failed", content_hash: previousHash });
    },
  );

  it("indexes the readable pages of a new scan of which the engine refused one", async () => {
    const lines: KnowledgeLogEvent[] = [];
    answers = (page): OcrPageResult =>
      page === 1 ? reads(OLD_TEXT) : { ok: false, reason: "engine-error" };
    await run(SCAN_V2, "minutes.pdf", { write: (line) => void lines.push(line) });

    expect(documentRow()).toMatchObject({ status: "extracted", parser_version: "3.refused" });
    expect(passages()).toContain(OLD_TEXT);
    const extracted = lines.find((line) => line.op === "indexing.document.extracted");
    expect(extracted?.extra).toMatchObject({ recognitionRefusal: "engine-error" });
  });

  it("takes a newer partial reading over an older partial one", async () => {
    answers = (page): OcrPageResult =>
      page === 1 ? reads(OLD_TEXT) : { ok: false, reason: "unsupported-input" };
    await run(SCAN_V2);

    answers = (page): OcrPageResult =>
      page === 1 ? reads(NEW_TEXT) : { ok: false, reason: "unsupported-input" };
    await run(buildTextPdf(["", "", ""]));

    expect(passages()).toContain(NEW_TEXT);
  });

  it("keeps a partly read scan on later runs without calling it failed", async () => {
    answers = (page): OcrPageResult =>
      page === 1 ? reads(OLD_TEXT) : { ok: false, reason: "unsupported-input" };
    await run(SCAN_V2);
    const before = passages();

    const events = await run(SCAN_V2);

    expect(events.some((event) => event.kind === "document-failed")).toBe(false);
    expect(passages()).toBe(before);
    expect(documentRow().status).toBe("extracted");
  });

  it("keeps the text of an unchanged scan that no engine can read any more", async () => {
    answers = (): OcrPageResult => reads(OLD_TEXT);
    await run(SCAN_V1);
    store._internal.db.exec("UPDATE documents SET parser_version = '3.refused'");
    const before = passages();

    answers = (): OcrPageResult => ({ ok: false, reason: "ocr-not-configured" });
    await run(SCAN_V1);

    expect(passages()).toBe(before);
    expect(documentRow().status).toBe("failed");
  });

  it("records why a scan no run could recognise was left out", async () => {
    const lines: KnowledgeLogEvent[] = [];
    await runWithoutRecognition(SCAN_V1, "minutes.pdf", { write: (line) => void lines.push(line) });

    const skipped = lines.find((line) => line.op === "indexing.document.skipped");
    expect(skipped?.extra).toMatchObject({ recognitionRefusal: "ocr-not-configured" });
  });

  it("records why a scan it never read was left out", async () => {
    const lines: KnowledgeLogEvent[] = [];
    answers = (): OcrPageResult => ({ ok: false, reason: "unsupported-input" });
    await run(SCAN_V1, "minutes.pdf", { write: (line) => void lines.push(line) });

    const skipped = lines.find((line) => line.op === "indexing.document.skipped");
    expect(skipped?.extra).toMatchObject({ recognitionRefusal: "unsupported-input" });
  });

  it("withdraws the text of a scan that recognition read as empty after the change", async () => {
    answers = (): OcrPageResult => reads(OLD_TEXT);
    await run(SCAN_V1);

    answers = (): OcrPageResult => reads("");
    await run(SCAN_V2);

    expect(documentRow().status).toBe("unsupported");
    expect(passages()).toBe("");
  });

  it("takes the text layer of a file that replaces a scan", async () => {
    answers = (): OcrPageResult => reads(OLD_TEXT);
    await run(SCAN_V1);

    await run(buildTextPdf([NEW_TEXT]));

    expect(passages()).toContain(NEW_TEXT);
  });

  it("reads a scan again whose first reading was cancelled", async () => {
    const controller = new AbortController();
    answers = (): OcrPageResult => {
      controller.abort();
      return reads(OLD_TEXT);
    };
    await run(SCAN_V1, "minutes.pdf", undefined, controller.signal);

    answers = (): OcrPageResult => reads(OLD_TEXT);
    await run(SCAN_V1);

    expect(passages()).toContain(OLD_TEXT);
  });

  it("still calls a scan without any text unsupported", async () => {
    answers = (): OcrPageResult => reads("");
    await run(SCAN_V1);
    expect(documentRow().status).toBe("unsupported");
  });
});

describe("keeping usable text until a reading can replace it", () => {
  it("keeps stored text and records the parser failure if the OCR adapter throws", async () => {
    answers = (): OcrPageResult => reads(OLD_TEXT);
    await run(PICTURE_V1, "board.png");
    const { db } = store._internal;
    db.exec("DELETE FROM vectors");
    const previous = db.prepare("SELECT normalized_text FROM document_texts").get();
    const { content_hash: previousHash } = documentRow();
    const lines: KnowledgeLogEvent[] = [];
    answers = (): OcrPageResult => {
      throw new Error("synthetic adapter throw");
    };

    await run(PICTURE_V2, "board.png", { write: (line) => void lines.push(line) });

    expect(previous).toBeDefined();
    expect(db.prepare("SELECT normalized_text FROM document_texts").get()).toEqual(previous);
    expect(documentRow()).toMatchObject({ status: "failed", content_hash: previousHash });
    const failure = lines.find((line) => line.op === "indexing.document.extraction-failed");
    expect(failure?.correlationId).toBeTypeOf("string");
    expect(failure?.extra).toMatchObject({ failureKind: "PARSER_FAILED" });
    expect(JSON.stringify(lines)).not.toContain("synthetic adapter throw");
  });

  it("indexes the retained scan when an earlier read stored only its text", async () => {
    answers = (page): OcrPageResult =>
      page === 1 ? reads(OLD_TEXT) : { ok: false, reason: "unsupported-input" };
    const relativePath = "minutes.pdf";
    await extractDocument(
      {
        store,
        fs: memoryFs(ROOT, [{ relativePath, content: SCAN_V2 }]),
        parserRegistry: createDefaultParserRegistry({ ocrAdapter: ocr }),
      },
      { capsuleId: CAPSULE, source, file: { relativePath, sizeBytes: SCAN_V2.byteLength } },
    );
    expect(documentRow()).toMatchObject({ status: "extracted", parser_version: "3.refused" });
    expect(passages()).toBe("");

    await run(SCAN_V2);

    expect(passages()).toContain(OLD_TEXT);
    expect(documentRow().parser_version).toBe("3.refused");
  });

  it.each(["buffered", "progressive"] as const)(
    "indexes the retained scan after a failed %s embedding",
    async (path) => {
      answers = (page): OcrPageResult =>
        page === 1 ? reads(OLD_TEXT) : { ok: false, reason: "unsupported-input" };
      const healthy = happyAdapter();
      const offline: typeof healthy = {
        ...healthy,
        request: (request) =>
          request.input.includes(OLD_TEXT)
            ? Promise.resolve({ ok: false, kind: "invalid-response" })
            : healthy.request(request),
      };
      await run(SCAN_V2, "minutes.pdf", undefined, undefined, offline, path === "progressive");
      expect(documentRow()).toMatchObject({ status: "failed", parser_version: "3.refused" });
      expect(passages()).toBe("");

      await run(SCAN_V2, "minutes.pdf", undefined, undefined, healthy, path === "progressive");

      const { db } = store._internal;
      expect(db.prepare("SELECT COUNT(*) AS count FROM vectors").get()).toMatchObject({ count: 1 });
      const text =
        path === "buffered"
          ? passages()
          : JSON.stringify(
              db
                .prepare("SELECT normalized_text FROM document_text_windows ORDER BY window_index")
                .all(),
            );
      expect(text).toContain(OLD_TEXT);
      expect(documentRow()).toMatchObject({ status: "extracted", parser_version: "3.refused" });
    },
  );

  it.each(["engine-error", "timeout", "unsupported-input"] as const)(
    "keeps a changed image's stored text even before it has vectors (%s)",
    async (reason) => {
      answers = (): OcrPageResult => reads(OLD_TEXT);
      await run(PICTURE_V1, "board.png");
      const db = store._internal.db;
      db.exec("DELETE FROM vectors");
      const before = db.prepare("SELECT normalized_text FROM document_texts").get();
      const { content_hash: previousHash } = documentRow();
      expect(before).toBeDefined();

      answers = (): OcrPageResult => ({ ok: false, reason });
      await run(PICTURE_V2, "board.png");

      expect(db.prepare("SELECT normalized_text FROM document_texts").get()).toEqual(before);
      expect(documentRow()).toMatchObject({ status: "failed", content_hash: previousHash });

      answers = (): OcrPageResult => reads(NEW_TEXT);
      await run(PICTURE_V2, "board.png");
      expect(passages()).toContain(NEW_TEXT);
      expect(documentRow().content_hash).not.toBe(previousHash);
    },
  );

  it("leaves the previous image untouched when recognition is stopped before vectors exist", async () => {
    answers = (): OcrPageResult => reads(OLD_TEXT);
    await run(PICTURE_V1, "board.png");
    const db = store._internal.db;
    db.exec("DELETE FROM vectors");
    const before = documentRow();
    const previousText = db.prepare("SELECT normalized_text FROM document_texts").get();
    expect(previousText).toBeDefined();
    const controller = new AbortController();
    answers = (): OcrPageResult => {
      controller.abort();
      return { ok: false, reason: "timeout" };
    };

    await run(PICTURE_V2, "board.png", undefined, controller.signal);

    expect(documentRow()).toEqual(before);
    expect(db.prepare("SELECT normalized_text FROM document_texts").get()).toEqual(previousText);
  });

  it.each(["fewer", "different", "empty"] as const)(
    "keeps the readable pages of identical bytes after a %s reading",
    async (coverage) => {
      const scan = buildTextPdf(["", "", ""]);
      answers = (page): OcrPageResult =>
        page < 3 ? reads(`${OLD_TEXT} ${String(page)}`) : { ok: false, reason: "timeout" };
      await run(scan);
      const previous = passages();
      expect(previous).toContain(`${OLD_TEXT} 2`);

      answers = (page): OcrPageResult => {
        if (coverage === "empty") return reads("");
        if (page === 3 || (coverage === "different" && page === 2)) return reads(NEW_TEXT);
        return { ok: false, reason: "unsupported-input" };
      };
      await run(scan);

      expect(passages()).toBe(previous);
    },
  );

  it.each(["buffered", "progressive"] as const)(
    "stops calling a %s reading failed once a retry reads its accepted pages again",
    async (path) => {
      const progressive = path === "progressive";
      const scan = buildTextPdf(["", ""]);
      const partial = (page: number): OcrPageResult =>
        page === 1 ? reads(OLD_TEXT) : { ok: false, reason: "unsupported-input" };
      const rerun = (): Promise<readonly IndexingEvent[]> =>
        run(scan, "minutes.pdf", undefined, undefined, happyAdapter(), progressive);
      answers = partial;
      await rerun();
      answers = (): OcrPageResult => ({ ok: false, reason: "engine-error" });
      await rerun();
      expect(documentRow().status).toBe("failed");

      answers = partial;
      await rerun();

      expect(documentRow()).toMatchObject({ status: "extracted", parser_version: "3.refused" });
      expect(
        store._internal.db
          .prepare("SELECT id FROM parser_diagnostics WHERE id LIKE '%#replacement-read'")
          .all(),
      ).toEqual([]);
    },
  );

  it("records the refusal of a partly read large PDF", async () => {
    const lines: KnowledgeLogEvent[] = [];
    answers = (page): OcrPageResult =>
      page === 1 ? reads(OLD_TEXT) : { ok: false, reason: "engine-error" };

    await run(
      buildTextPdf(["", ""]),
      "minutes.pdf",
      { write: (line) => void lines.push(line) },
      undefined,
      happyAdapter(),
      true,
    );

    expect(lines.find((line) => line.op === "indexing.document.extracted")?.extra).toMatchObject({
      recognitionRefusal: "engine-error",
    });
  });

  it("does not rebuild the same partial reading when recognition is refused again", async () => {
    const lines: KnowledgeLogEvent[] = [];
    const attemptedPages: number[] = [];
    answers = (page): OcrPageResult => {
      attemptedPages.push(page);
      return page === 1 ? reads(OLD_TEXT) : { ok: false, reason: "unsupported-input" };
    };
    await run(SCAN_V2);
    attemptedPages.length = 0;
    const before = passages();

    const events = await run(SCAN_V2, "minutes.pdf", { write: (line) => void lines.push(line) });

    expect(attemptedPages).toEqual([1, 2]);
    expect(passages()).toBe(before);
    expect(events.some((event) => event.kind === "document-embedded")).toBe(false);
    expect(lines.some((line) => line.op === "indexing.document.chunked")).toBe(false);
    expect(lines.find((line) => line.op === "indexing.document.skipped")?.extra).toMatchObject({
      recognitionRefusal: "unsupported-input",
    });
  });

  it("keeps an improved reading of the same bytes and settles it when the last page can be read", async () => {
    const scan = buildTextPdf(["", "", ""]);
    answers = (page): OcrPageResult =>
      page === 1 ? reads(OLD_TEXT) : { ok: false, reason: "unsupported-input" };
    await run(scan);

    answers = (page): OcrPageResult => {
      if (page === 1) return reads(OLD_TEXT);
      return page === 2 ? reads(NEW_TEXT) : { ok: false, reason: "unsupported-input" };
    };
    await run(scan);
    expect(passages()).toContain(OLD_TEXT);
    expect(passages()).toContain(NEW_TEXT);
    expect(documentRow().parser_version).toBe("3.refused");

    answers = (page): OcrPageResult => reads(page === 1 ? OLD_TEXT : page === 2 ? NEW_TEXT : "");
    await run(scan);
    expect(documentRow().parser_version).toBe("3");
    expect(passages()).toContain(NEW_TEXT);
  });

  it("uses the readable parts of changed bytes when only the input is refused", async () => {
    answers = (): OcrPageResult => reads(OLD_TEXT);
    await run(SCAN_V1);

    answers = (page): OcrPageResult =>
      page === 1 ? reads(NEW_TEXT) : { ok: false, reason: "unsupported-input" };
    await run(SCAN_V2);

    expect(passages()).toContain(NEW_TEXT);
    expect(passages()).not.toContain(`"${OLD_TEXT}`);
    expect(documentRow()).toMatchObject({ status: "extracted", parser_version: "3.refused" });
  });

  it("uses the temporary reason when lasting and temporary page refusals occur together", async () => {
    const lines: KnowledgeLogEvent[] = [];
    answers = (page): OcrPageResult => ({
      ok: false,
      reason: page === 1 ? "unsupported-input" : "engine-error",
    });

    await run(SCAN_V2, "minutes.pdf", { write: (line) => void lines.push(line) });

    expect(
      lines.find((line) => line.op === "indexing.document.extraction-failed")?.extra,
    ).toMatchObject({ recognitionRefusal: "engine-error" });
  });
});

describe("a pod an earlier version emptied", () => {
  // What 1.11.0 left behind: the refused scan stored as unsupported under the new content hash.
  function emptiedByEarlierVersion(): void {
    store._internal.db.exec("UPDATE documents SET parser_version = '2'");
    // Version 2 worded every refusal this way.
    store._internal.db.exec(
      "UPDATE parser_diagnostics SET message = 'ocr adapter returned ok:false (engine-error)' " +
        "WHERE message LIKE 'text recognition failed%'",
    );
  }

  it("reads the unchanged file again on the next run", async () => {
    answers = (): OcrPageResult => reads("");
    await run(SCAN_V1);
    emptiedByEarlierVersion();

    answers = (): OcrPageResult => reads(OLD_TEXT);
    await run(SCAN_V1);

    expect(documentRow()).toMatchObject({ status: "extracted", parser_version: "3" });
    expect(passages()).not.toBe("");
  });

  // What the repair of 1.11.0 stored: it had no recognition, so another parser judged the file.
  it.each([
    ["minutes.pdf", SCAN_V1, "pdf"],
    ["board.png", PICTURE_V1, "unsupported"],
    [
      "board.img",
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]),
      "unsupported",
    ],
  ])("reads %s again that the repair stored without recognition", async (name, content, parser) => {
    await runWithoutRecognition(content, name);
    store._internal.db.exec(
      "UPDATE documents SET parser_version = REPLACE(parser_version, '.refused', '')",
    );
    expect(store._internal.db.prepare("SELECT parser_id FROM documents").get()).toMatchObject({
      parser_id: parser,
    });

    answers = (): OcrPageResult => reads(OLD_TEXT);
    await run(content, name);

    expect(passages()).toContain(OLD_TEXT);
    // No parser changed: the run that had no recognition never judged the file.
    expect(
      store._internal.db
        .prepare("SELECT 1 FROM parser_diagnostics WHERE code = 'PARSER_VERSION_CHANGED'")
        .all(),
    ).toHaveLength(0);
  });

  it("reads a scan again of which an earlier version left a page out", async () => {
    answers = (page): OcrPageResult =>
      page === 1 ? reads(OLD_TEXT) : { ok: false, reason: "unsupported-input" };
    await run(SCAN_V2);
    emptiedByEarlierVersion();
    expect(documentRow().status).toBe("extracted");

    answers = (): OcrPageResult => reads(NEW_TEXT);
    await run(SCAN_V2);

    expect(passages()).toContain(NEW_TEXT);
  });

  it("keeps a partial older reading during a refused parser upgrade and retries it", async () => {
    answers = (page): OcrPageResult =>
      page === 1 ? reads(OLD_TEXT) : { ok: false, reason: "engine-error" };
    await run(SCAN_V2);
    emptiedByEarlierVersion();
    const previous = passages();
    expect(previous).toContain(OLD_TEXT);

    let attempts = 0;
    answers = (): OcrPageResult => {
      attempts += 1;
      return { ok: false, reason: "ocr-not-configured" };
    };
    await run(SCAN_V2);
    expect(attempts).toBeGreaterThan(0);
    expect(passages()).toBe(previous);

    answers = (): OcrPageResult => reads(NEW_TEXT);
    await run(SCAN_V2);
    expect(passages()).toContain(NEW_TEXT);
    expect(documentRow()).toMatchObject({ status: "extracted", parser_version: "3" });
  });

  it("replaces a partial 1.11.0 reading with readable text from changed bytes", async () => {
    answers = (page): OcrPageResult =>
      page === 1 ? reads(OLD_TEXT) : { ok: false, reason: "engine-error" };
    await run(SCAN_V2);
    emptiedByEarlierVersion();
    expect(passages()).toContain(OLD_TEXT);

    answers = (page): OcrPageResult =>
      page === 1 ? reads(NEW_TEXT) : { ok: false, reason: "engine-error" };
    await run(buildTextPdf(["", "", ""]));

    expect(documentRow().status).toBe("extracted");
    expect(passages()).toContain(NEW_TEXT);
  });

  it("does not recognise text again for a scan that was read", async () => {
    answers = (): OcrPageResult => reads(OLD_TEXT);
    await run(SCAN_V1);
    emptiedByEarlierVersion();

    let pagesRead = 0;
    answers = (): OcrPageResult => {
      pagesRead += 1;
      return reads(NEW_TEXT);
    };
    await run(SCAN_V1);

    expect(pagesRead).toBe(0);
  });
});

async function runWithoutRecognition(
  content: Uint8Array,
  name = "minutes.pdf",
  logSink?: KnowledgeLogSink,
): Promise<void> {
  const job = runIndexingJob({
    capsuleId: CAPSULE,
    store,
    parserRegistry: createDefaultParserRegistry(),
    workspaceFs: memoryFs(ROOT, [{ relativePath: name, content }]),
    embeddingAdapter: happyAdapter(),
    ...(logSink === undefined ? {} : { logSink }),
  });
  for await (const event of job) expect(event.kind).toBeDefined();
}

// A run whose registry has no recognition at all, as connector and manual Pods have.
describe("a later run with no text recognition wired", () => {
  it.each([
    ["minutes.pdf", SCAN_V1, SCAN_V2],
    ["board.png", PICTURE_V1, PICTURE_V2],
  ])("keeps recognised text of %s after a change", async (name, first, second) => {
    answers = (): OcrPageResult => reads(OLD_TEXT);
    await run(first, name);
    const before = passages();
    expect(before).toContain(OLD_TEXT);

    const lines: KnowledgeLogEvent[] = [];
    await runWithoutRecognition(second, name, { write: (line) => void lines.push(line) });

    expect(passages()).toBe(before);
    expect(documentRow().status).toBe("failed");
    const failed = lines.find((line) => line.op === "indexing.document.extraction-failed");
    expect(failed?.extra).toMatchObject({ recognitionRefusal: "ocr-not-configured" });
  });
});
