import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type {
  KnowledgeCapsuleId,
  KnowledgeSource,
  KnowledgeSourceId,
  ParserResult,
} from "@oscharko-dev/keiko-contracts";

import { addSourceToCapsule } from "../source-lifecycle.js";
import { createCapsule } from "../capsule-lifecycle.js";
import { freshStore, sampleCapsuleInput } from "../_support.js";
import type { KnowledgeStore } from "../store.js";
import { readPdfDocumentBlob } from "../document-blob-store.js";
import {
  createDefaultParserRegistry,
  buildParserOptions,
  createParserRegistry,
  createOcrPipelineParser,
  nullOcrAdapter,
  registerParser,
} from "../parsers/index.js";
import type {
  AsyncParserAdapter,
  OcrAdapter,
  ParserAdapter,
  ParserOptions,
  ParserRegistry,
  ParserSelectionInput,
} from "../parsers/index.js";
import type { ExtractionResult } from "./types.js";
import {
  PDF_NO_TEXT_LAYER,
  PDF_TEXT_LAYER,
  PNG_MAGIC,
  XLSX_SIMPLE,
  oleEncryptedPackage,
} from "../parsers/parser-test-fixtures.js";
import { buildPptx, paragraphXml, shapeXml, slidePartXml } from "../parsers/pptx-test-fixtures.js";

import { extractDocument } from "./extract.js";
import { folderScope, memoryFs } from "./test-support.js";
import { documentIdFor } from "./types.js";

const ROOT = "/srv/docs";
const PDF_PARSE_TIMEOUT_MS = 15_000;

interface CountRow {
  readonly n: number;
}

let store: KnowledgeStore;
let cleanup: () => void;
let capsuleId: KnowledgeCapsuleId;
let source: KnowledgeSource;

beforeEach(() => {
  const fresh = freshStore();
  store = fresh.store;
  cleanup = fresh.cleanup;
  const cap = createCapsule(store, sampleCapsuleInput());
  capsuleId = cap.id;
  source = addSourceToCapsule(store, capsuleId, {
    id: "src-1" as KnowledgeSourceId,
    displayName: "docs",
    tags: [],
    scope: folderScope(ROOT),
  });
});

afterEach(() => {
  cleanup();
});

function count(table: string, params: Record<string, unknown> = {}): number {
  const row = store._internal.db
    .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE capsule_id = :c`)
    .get({ c: capsuleId, ...params });
  return (row as CountRow | undefined)?.n ?? 0;
}

describe("extractDocument — markdown success path", () => {
  it("persists a documents row with full lineage and content_hash", async () => {
    const fs = memoryFs(ROOT, [{ relativePath: "README.md", content: "# Hello\n\nWorld" }]);
    const registry = createDefaultParserRegistry();
    const result = await extractDocument(
      { fs, store, parserRegistry: registry },
      {
        capsuleId,
        source,
        file: { relativePath: "README.md", sizeBytes: 14 },
      },
    );
    expect(result.outcome.kind).toBe("persisted");
    if (result.outcome.kind !== "persisted") return;
    const doc = result.outcome.document;
    expect(doc.capsuleId).toBe(capsuleId);
    expect(doc.sourceId).toBe(source.id);
    expect(doc.documentPath).toBe("README.md");
    expect(doc.status).toBe("extracted");
    expect(doc.safeDisplayName).toBe("README.md");
    expect(doc.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(doc.parser.parserId).toBe("text");
    expect(count("documents")).toBe(1);
    expect(count("parsed_units")).toBeGreaterThan(0);
    const textRow = store._internal.db
      .prepare(
        "SELECT normalized_text FROM document_texts WHERE capsule_id = :c AND document_id = :d",
      )
      .get({ c: capsuleId, d: doc.id }) as { readonly normalized_text?: string } | undefined;
    expect(textRow?.normalized_text).toBe("# Hello\n\nWorld");
  });

  it("reads a text file its name alone identifies (#4235)", async () => {
    const fs = memoryFs(ROOT, [{ relativePath: "docs/README", content: "Installation" }]);
    const result = await extractDocument(
      { fs, store, parserRegistry: createDefaultParserRegistry() },
      {
        capsuleId,
        source,
        file: { relativePath: "docs/README", sizeBytes: 12 },
      },
    );

    expect(result.outcome.kind).toBe("persisted");
    if (result.outcome.kind !== "persisted") return;
    expect(result.outcome.document.parser.parserId).toBe("text");
  });

  it("persists colliding-looking filenames as separate documents", async () => {
    const fs = memoryFs(ROOT, [
      { relativePath: "a#u0.md", content: "# Hash" },
      { relativePath: "a%23u0.md", content: "# Percent" },
    ]);
    const registry = createDefaultParserRegistry();

    const first = await extractDocument(
      { fs, store, parserRegistry: registry },
      {
        capsuleId,
        source,
        file: { relativePath: "a#u0.md", sizeBytes: 6 },
      },
    );
    const second = await extractDocument(
      { fs, store, parserRegistry: registry },
      {
        capsuleId,
        source,
        file: { relativePath: "a%23u0.md", sizeBytes: 9 },
      },
    );

    expect(first.outcome.kind).toBe("persisted");
    expect(second.outcome.kind).toBe("persisted");
    if (first.outcome.kind !== "persisted" || second.outcome.kind !== "persisted") return;
    expect(first.outcome.document.id).not.toBe(second.outcome.document.id);
    expect(count("documents")).toBe(2);
    expect(count("document_texts")).toBe(2);
  });

  it("records partial extraction coverage when a standard parser hits the unit limit", async () => {
    const content = "first page";
    const fs = memoryFs(ROOT, [{ relativePath: "limited.txt", content }]);
    const adapter: ParserAdapter = {
      capability: {
        parserId: "unit-limited-parser",
        parserVersion: "1",
        matches: () => true,
      },
      parse: (input: ParserSelectionInput, options: ParserOptions): ParserResult =>
        ({
          documentId: input.documentId,
          parser: { parserId: "unit-limited-parser", parserVersion: "1" },
          pages: [
            {
              documentId: input.documentId,
              pageNumber: 1,
              characterStart: 0,
              characterEnd: content.length,
            },
          ],
          sections: [],
          units: [
            {
              kind: "page",
              documentId: input.documentId,
              pageNumber: 1,
              characterStart: 0,
              characterEnd: content.length,
            },
          ],
          diagnostics: [
            {
              code: "UNIT_LIMIT_REACHED",
              documentId: input.documentId,
              message: "reached maxUnitsPerDocument=1",
              severity: "info",
            },
          ],
          normalizedText: content,
          extractedAt: options.now(),
        }) as ParserResult,
    };
    const registry: ParserRegistry = {
      list: () => [adapter],
      resolve: () => ({ kind: "matched", adapter }),
    };

    const result = await extractDocument(
      { fs, store, parserRegistry: registry },
      { capsuleId, source, file: { relativePath: "limited.txt", sizeBytes: content.length } },
    );

    expect(result.outcome.kind).toBe("persisted");
    if (result.outcome.kind !== "persisted") return;
    const checkpoint = store._internal.db
      .prepare(
        "SELECT phase, coverage, page_cursor, extracted_text_bytes, terminal_diagnostics_json FROM extraction_checkpoints WHERE capsule_id = :c AND document_id = :d",
      )
      .get({ c: capsuleId, d: result.outcome.document.id }) as
      | {
          readonly coverage?: string;
          readonly extracted_text_bytes?: number;
          readonly page_cursor?: number;
          readonly phase?: string;
          readonly terminal_diagnostics_json?: string;
        }
      | undefined;

    expect(checkpoint).toMatchObject({
      coverage: "partial",
      extracted_text_bytes: Buffer.byteLength(content, "utf8"),
      page_cursor: 1,
      phase: "extracted",
    });
    expect(checkpoint?.terminal_diagnostics_json).toContain("UNIT_LIMIT_REACHED");
  });
});

describe("extractDocument — unsupported format", () => {
  it("writes status=unsupported and an UNSUPPORTED_FORMAT diagnostic", async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const fs = memoryFs(ROOT, [{ relativePath: "logo.png", content: pngBytes }]);
    const registry = createDefaultParserRegistry();
    const result = await extractDocument(
      { fs, store, parserRegistry: registry },
      {
        capsuleId,
        source,
        file: { relativePath: "logo.png", sizeBytes: pngBytes.byteLength },
      },
    );
    expect(result.outcome.kind).toBe("persisted");
    if (result.outcome.kind !== "persisted") return;
    expect(result.outcome.document.status).toBe("unsupported");
    expect(result.diagnostics.some((d) => d.code === "UNSUPPORTED_FORMAT")).toBe(true);
    const diagCount = count("parser_diagnostics");
    expect(diagCount).toBeGreaterThanOrEqual(1);
  });

  it("treats an unknown file type as unsupported instead of extracted", async () => {
    const bytes = new TextEncoder().encode("opaque payload");
    const fs = memoryFs(ROOT, [{ relativePath: "artifact.unknownext", content: bytes }]);
    const registry = createDefaultParserRegistry();
    const result = await extractDocument(
      { fs, store, parserRegistry: registry },
      {
        capsuleId,
        source,
        file: { relativePath: "artifact.unknownext", sizeBytes: bytes.byteLength },
      },
    );
    expect(result.outcome.kind).toBe("persisted");
    if (result.outcome.kind !== "persisted") return;
    expect(result.outcome.document.status).toBe("unsupported");
    expect(result.outcome.document.parser.parserId).toBe("unsupported");
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ code: "UNSUPPORTED_FORMAT", severity: "info" }),
    );
    const units = store._internal.db
      .prepare(
        "SELECT kind FROM parsed_units WHERE capsule_id = :c AND document_id = :d ORDER BY id ASC",
      )
      .all({ c: capsuleId, d: result.outcome.document.id }) as unknown as readonly {
      readonly kind: string;
    }[];
    expect(units.map((row) => row.kind)).toContain("unsupported-media");
  });
});

describe("extractDocument — parser failure", () => {
  it("marks malformed parser output as failed instead of extracted", async () => {
    const content = new TextEncoder().encode("{ not json");
    const fs = memoryFs(ROOT, [{ relativePath: "broken.json", content }]);
    const registry = createDefaultParserRegistry();
    const result = await extractDocument(
      { fs, store, parserRegistry: registry },
      {
        capsuleId,
        source,
        file: { relativePath: "broken.json", sizeBytes: content.byteLength },
      },
    );

    expect(result.outcome.kind).toBe("failed");
    if (result.outcome.kind !== "failed") return;
    expect(result.outcome.error.code).toBe("MALFORMED_INPUT");
    expect(result.outcome.document.status).toBe("failed");
    expect(result.outcome.document.parser.parserId).toBe("json");
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ code: "MALFORMED_INPUT", severity: "error" }),
    );
    expect(count("documents")).toBe(1);
    expect(count("parser_diagnostics")).toBe(1);
    expect(count("parsed_units")).toBe(0);
  });

  it("persists a password-protected deck as failed with the closed encrypted diagnostic and no text", async () => {
    const content = oleEncryptedPackage();
    const fs = memoryFs(ROOT, [{ relativePath: "locked.pptx", content }]);
    const result = await extractDocument(
      { fs, store, parserRegistry: createDefaultParserRegistry() },
      {
        capsuleId,
        source,
        file: { relativePath: "locked.pptx", sizeBytes: content.byteLength },
      },
    );

    expect(result.outcome.kind).toBe("failed");
    if (result.outcome.kind !== "failed") return;
    expect(result.outcome.document.parser.parserId).toBe("pptx");
    expect(result.outcome.error.message).toBe(
      "pptx is protected or in an old Office format; save an unprotected current copy and reindex",
    );
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ code: "ENCRYPTED_DOCUMENT", severity: "error" }),
    ]);
    expect(count("parsed_units")).toBe(0);
  });
});

describe("extractDocument — normalized binary text", () => {
  it(
    "persists extracted text for binary parsers that emit normalized content",
    async () => {
      const expectedPdfBytes = Buffer.from(PDF_TEXT_LAYER);
      const fs = memoryFs(ROOT, [{ relativePath: "policy.pdf", content: PDF_TEXT_LAYER }]);
      const registry = createDefaultParserRegistry();
      const result = await extractDocument(
        { fs, store, parserRegistry: registry },
        {
          capsuleId,
          source,
          file: { relativePath: "policy.pdf", sizeBytes: PDF_TEXT_LAYER.byteLength },
        },
      );
      expect(result.outcome.kind).toBe("persisted");
      if (result.outcome.kind !== "persisted") return;
      const row = store._internal.db
        .prepare(
          "SELECT normalized_text FROM document_texts WHERE capsule_id = :c AND document_id = :d",
        )
        .get({ c: capsuleId, d: result.outcome.document.id }) as
        { readonly normalized_text?: string } | undefined;
      expect(row?.normalized_text).toContain("Hello PDF");
      const blob = readPdfDocumentBlob(store, capsuleId, result.outcome.document.id);
      expect(blob.kind).toBe("ok");
      if (blob.kind !== "ok") return;
      expect(Buffer.from(blob.blob.bytes).equals(expectedPdfBytes)).toBe(true);
    },
    PDF_PARSE_TIMEOUT_MS,
  );

  it("persists XLSX workbook text and row lineage", async () => {
    const fs = memoryFs(ROOT, [{ relativePath: "controls.xlsx", content: XLSX_SIMPLE }]);
    const registry = createDefaultParserRegistry();
    const result = await extractDocument(
      { fs, store, parserRegistry: registry },
      {
        capsuleId,
        source,
        file: { relativePath: "controls.xlsx", sizeBytes: XLSX_SIMPLE.byteLength },
      },
    );
    expect(result.outcome.kind).toBe("persisted");
    if (result.outcome.kind !== "persisted") return;
    expect(result.outcome.document.status).toBe("extracted");
    expect(result.outcome.document.parser.parserId).toBe("xlsx");
    expect(result.outcome.document.mediaType).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    const row = store._internal.db
      .prepare(
        "SELECT normalized_text FROM document_texts WHERE capsule_id = :c AND document_id = :d",
      )
      .get({ c: capsuleId, d: result.outcome.document.id }) as
      { readonly normalized_text?: string } | undefined;
    expect(row?.normalized_text).toContain(
      "Controls!2: Key=Control-17 | Value=Encrypt backups | Column C=Q4 & audit",
    );
    const unitRows = store._internal.db
      .prepare(
        "SELECT kind, table_name, row_index FROM parsed_units WHERE capsule_id = :c AND document_id = :d ORDER BY id ASC",
      )
      .all({ c: capsuleId, d: result.outcome.document.id }) as unknown as readonly {
      readonly kind: string;
      readonly table_name: string | null;
      readonly row_index: number | null;
    }[];
    expect(unitRows).toContainEqual({
      kind: "csv-row",
      table_name: "Controls",
      row_index: 1,
    });
  });

  it("persists PPTX slide text and slide section lineage", async () => {
    const deck = buildPptx([
      {
        file: "slide1.xml",
        relationshipId: "rId1",
        xml: slidePartXml(
          shapeXml("title", paragraphXml("Rollout plan")),
          shapeXml(undefined, paragraphXml("Phase one starts in March")),
        ),
        notes: ["Owner is the platform team"],
      },
    ]);
    const fs = memoryFs(ROOT, [{ relativePath: "plan.pptx", content: deck }]);
    const result = await extractDocument(
      { fs, store, parserRegistry: createDefaultParserRegistry() },
      { capsuleId, source, file: { relativePath: "plan.pptx", sizeBytes: deck.byteLength } },
    );
    expect(result.outcome.kind).toBe("persisted");
    if (result.outcome.kind !== "persisted") return;
    expect(result.outcome.document.status).toBe("extracted");
    expect(result.outcome.document.parser.parserId).toBe("pptx");
    expect(result.outcome.document.mediaType).toBe(
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    );
    const row = store._internal.db
      .prepare(
        "SELECT normalized_text FROM document_texts WHERE capsule_id = :c AND document_id = :d",
      )
      .get({ c: capsuleId, d: result.outcome.document.id }) as
      { readonly normalized_text?: string } | undefined;
    expect(row?.normalized_text).toContain("Phase one starts in March");
    expect(row?.normalized_text).toContain("Speaker notes: Owner is the platform team");
    const sections = store._internal.db
      .prepare(
        "SELECT kind FROM parsed_units WHERE capsule_id = :c AND document_id = :d ORDER BY id ASC",
      )
      .all({ c: capsuleId, d: result.outcome.document.id }) as unknown as readonly {
      readonly kind: string;
    }[];
    expect(sections).toEqual([{ kind: "section" }]);
  });
});

describe("extractDocument — unsupported OCR and scanned inputs", () => {
  it("marks a scanned PDF without a text layer as unsupported when OCR is not configured", async () => {
    const fs = memoryFs(ROOT, [{ relativePath: "scan.pdf", content: PDF_NO_TEXT_LAYER }]);
    const registry = createDefaultParserRegistry();
    const result = await extractDocument(
      { fs, store, parserRegistry: registry },
      {
        capsuleId,
        source,
        file: { relativePath: "scan.pdf", sizeBytes: PDF_NO_TEXT_LAYER.byteLength },
      },
    );
    expect(result.outcome.kind).toBe("persisted");
    if (result.outcome.kind !== "persisted") return;
    expect(result.outcome.document.status).toBe("unsupported");
    expect(result.outcome.document.parser.parserId).toBe("pdf");
    expect(count("pages")).toBe(1);
    expect(count("document_texts")).toBe(0);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ code: "UNSUPPORTED_FORMAT", severity: "info" }),
    );
  });

  it("routes scanned PDFs through registered OCR and persists recognized text", async () => {
    const fs = memoryFs(ROOT, [{ relativePath: "scan.pdf", content: PDF_NO_TEXT_LAYER }]);
    const adapter: OcrAdapter = {
      kind: "ocr",
      ocrPage: (input) =>
        Promise.resolve({
          ok: true,
          text: `OCR page ${String(input.pageNumber)}`,
          confidence: 0.92,
        }),
    };
    const registry = createDefaultParserRegistry({ ocrAdapter: adapter });
    const result = await extractDocument(
      { fs, store, parserRegistry: registry },
      {
        capsuleId,
        source,
        file: { relativePath: "scan.pdf", sizeBytes: PDF_NO_TEXT_LAYER.byteLength },
      },
    );
    expect(result.outcome.kind).toBe("persisted");
    if (result.outcome.kind !== "persisted") return;
    expect(result.outcome.document.status).toBe("extracted");
    expect(result.outcome.document.parser.parserId).toBe("ocr-pipeline");
    const textRow = store._internal.db
      .prepare(
        "SELECT normalized_text FROM document_texts WHERE capsule_id = :c AND document_id = :d",
      )
      .get({ c: capsuleId, d: result.outcome.document.id }) as
      { readonly normalized_text?: string } | undefined;
    expect(textRow?.normalized_text).toBe("OCR page 1");
    const units = store._internal.db
      .prepare(
        "SELECT kind, page_number FROM parsed_units WHERE capsule_id = :c AND document_id = :d ORDER BY id ASC",
      )
      .all({ c: capsuleId, d: result.outcome.document.id }) as unknown as readonly {
      readonly kind: string;
      readonly page_number: number | null;
    }[];
    expect(units).toContainEqual({ kind: "page", page_number: 1 });
  });

  it("marks OCR-pipeline fallback results as unsupported instead of extracted", async () => {
    const fs = memoryFs(ROOT, [{ relativePath: "diagram.png", content: PNG_MAGIC }]);
    let registry = createParserRegistry();
    registry = registerParser(registry, createOcrPipelineParser(nullOcrAdapter));
    const result = await extractDocument(
      { fs, store, parserRegistry: registry },
      {
        capsuleId,
        source,
        file: { relativePath: "diagram.png", sizeBytes: PNG_MAGIC.byteLength },
      },
    );
    expect(result.outcome.kind).toBe("persisted");
    if (result.outcome.kind !== "persisted") return;
    expect(result.outcome.document.status).toBe("unsupported");
    expect(result.outcome.document.parser.parserId).toBe("ocr-pipeline");
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ code: "UNSUPPORTED_FORMAT", severity: "info" }),
    );
  });
});

describe("extractDocument — oversized file", () => {
  it("writes status=failed and an OVERSIZED_FILE diagnostic without parsing", async () => {
    const big = "x".repeat(2048);
    const fs = memoryFs(ROOT, [{ relativePath: "big.txt", content: big }]);
    const registry = createDefaultParserRegistry();
    const result = await extractDocument(
      { fs, store, parserRegistry: registry },
      {
        capsuleId,
        source,
        file: { relativePath: "big.txt", sizeBytes: 2048 },
        parserOptions: buildParserOptions({ maxBytes: 1024 }),
      },
    );
    expect(result.outcome.kind).toBe("failed");
    if (result.outcome.kind !== "failed") return;
    expect(result.outcome.document.status).toBe("failed");
    expect(result.outcome.error.code).toBe("OVERSIZED_FILE");
    expect(count("documents")).toBe(1);
    expect(count("parser_diagnostics")).toBe(1);
    expect(count("parsed_units")).toBe(0);
  });

  it("detects oversized reads when discovered size metadata is stale", async () => {
    const content = "x".repeat(5);
    const fs = memoryFs(ROOT, [{ relativePath: "stale.txt", content }]);
    const registry = createDefaultParserRegistry();
    const result = await extractDocument(
      { fs, store, parserRegistry: registry },
      {
        capsuleId,
        source,
        file: { relativePath: "stale.txt", sizeBytes: 1 },
        parserOptions: buildParserOptions({ maxBytes: 4 }),
      },
    );
    expect(result.outcome.kind).toBe("failed");
    if (result.outcome.kind !== "failed") return;
    expect(result.outcome.error.code).toBe("OVERSIZED_FILE");
    expect(result.outcome.document.status).toBe("failed");
    expect(result.outcome.document.sizeBytes).toBe(5);
    expect(count("parsed_units")).toBe(0);
  });
});

describe("extractDocument — re-extract fast-path", () => {
  it("skips the parse when content_hash matches the stored row", async () => {
    const fs = memoryFs(ROOT, [{ relativePath: "README.md", content: "stable bytes" }]);
    const registry = createDefaultParserRegistry();
    const first = await extractDocument(
      { fs, store, parserRegistry: registry },
      { capsuleId, source, file: { relativePath: "README.md", sizeBytes: 12 } },
    );
    expect(first.outcome.kind).toBe("persisted");
    if (first.outcome.kind !== "persisted") return;
    const firstExtractedAt = first.outcome.document.lastExtractedAt;
    // Wait one ms-tick so a re-parse would update the timestamp.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await extractDocument(
      { fs, store, parserRegistry: registry },
      { capsuleId, source, file: { relativePath: "README.md", sizeBytes: 12 } },
    );
    expect(second.outcome.kind).toBe("skipped");
    if (second.outcome.kind !== "skipped") return;
    expect(second.outcome.reason).toBe("unchanged");
    expect(second.outcome.document.lastExtractedAt).toBe(firstExtractedAt);
    expect(second.diagnostics).toStrictEqual([]);
  });

  describe("when the parser has changed since the document was read", () => {
    function readerOfVersion(parserVersion: string, text: string): ParserRegistry {
      const adapter: ParserAdapter = {
        capability: { parserId: "fake-reader", parserVersion, matches: () => true },
        parse: (input: ParserSelectionInput, options: ParserOptions): ParserResult =>
          ({
            extractedAt: options.now(),
            documentId: input.documentId,
            parser: { parserId: "fake-reader", parserVersion },
            normalizedText: text,
            pages: [],
            sections: [],
            units: [],
            diagnostics: [],
          }) as ParserResult,
      };
      return registerParser(createParserRegistry(), adapter);
    }

    async function read(registry: ParserRegistry): Promise<ExtractionResult> {
      const fs = memoryFs(ROOT, [{ relativePath: "x.md", content: "stable bytes" }]);
      return extractDocument(
        { fs, store, parserRegistry: registry },
        { capsuleId, source, file: { relativePath: "x.md", sizeBytes: 12 } },
      );
    }

    it("reads the unchanged file again, so a repaired parser reaches an existing Pod", async () => {
      await read(readerOfVersion("1", "wrong text"));
      const second = await read(readerOfVersion("2", "right text"));
      expect(second.outcome.kind).toBe("persisted");
      if (second.outcome.kind !== "persisted") return;
      expect(second.outcome.document.parser.parserVersion).toBe("2");
      expect(second.diagnostics.map((diagnostic) => diagnostic.code)).toContain(
        "PARSER_VERSION_CHANGED",
      );
    });

    it("reports the change body-free and only once", async () => {
      await read(readerOfVersion("1", "SECRET-BODY wrong"));
      const second = await read(readerOfVersion("2", "SECRET-BODY right"));
      const diagnostic = second.diagnostics.find(({ code }) => code === "PARSER_VERSION_CHANGED");
      expect(diagnostic?.severity).toBe("info");
      expect(diagnostic?.message).toBe("fake-reader parser version 1 replaced by 2");
      const third = await read(readerOfVersion("2", "SECRET-BODY right"));
      expect(third.outcome.kind).toBe("skipped");
      expect(third.diagnostics).toStrictEqual([]);
    });

    it("survives a second parser change of the same document", async () => {
      await read(readerOfVersion("1", "one"));
      await read(readerOfVersion("2", "two"));
      const third = await read(readerOfVersion("3", "three"));
      expect(third.outcome.kind).toBe("persisted");
    });

    it("keeps the stored text when no parser of that id exists any more", async () => {
      await read(readerOfVersion("1", "kept"));
      const registry = createDefaultParserRegistry();
      const second = await read(registry);
      expect(second.outcome.kind).toBe("skipped");
    });
  });

  it("re-parses when the content_hash changes", async () => {
    const registry = createDefaultParserRegistry();
    const fs1 = memoryFs(ROOT, [{ relativePath: "x.md", content: "v1" }]);
    await extractDocument(
      { fs: fs1, store, parserRegistry: registry },
      { capsuleId, source, file: { relativePath: "x.md", sizeBytes: 2 } },
    );
    const fs2 = memoryFs(ROOT, [{ relativePath: "x.md", content: "v2 differs" }]);
    const second = await extractDocument(
      { fs: fs2, store, parserRegistry: registry },
      { capsuleId, source, file: { relativePath: "x.md", sizeBytes: 10 } },
    );
    expect(second.outcome.kind).toBe("persisted");
  });
});

describe("extractDocument — path containment", () => {
  it("rejects a file whose realPath escapes the scope root", async () => {
    const fs = memoryFs(ROOT, [
      {
        relativePath: "shady.txt",
        content: "secret",
        realPathOverride: "/etc/passwd",
      },
    ]);
    const registry = createDefaultParserRegistry();
    const result = await extractDocument(
      { fs, store, parserRegistry: registry },
      { capsuleId, source, file: { relativePath: "shady.txt", sizeBytes: 6 } },
    );
    expect(result.outcome.kind).toBe("failed");
    if (result.outcome.kind !== "failed") return;
    expect(result.outcome.error.code).toBe("PATH_ESCAPE");
    expect(result.outcome.document.status).toBe("failed");
    expect(count("documents")).toBe(1);
    expect(count("parser_diagnostics")).toBe(1);
  });

  it("accepts files when the selected scope root resolves through a realpath symlink", async () => {
    const baseFs = memoryFs(ROOT, [{ relativePath: "guide.md", content: "# Guide" }]);
    const realRoot = `/private${ROOT}`;
    const toRequestedPath = (absolutePath: string): string =>
      absolutePath.startsWith(`${realRoot}/`)
        ? `${ROOT}/${absolutePath.slice(realRoot.length + 1)}`
        : absolutePath;
    const fs: ReturnType<typeof memoryFs> = {
      ...baseFs,
      realPath: (absolutePath: string): string => {
        if (absolutePath === ROOT) return realRoot;
        if (absolutePath === `${ROOT}/guide.md`) return `${realRoot}/guide.md`;
        return baseFs.realPath(absolutePath);
      },
      stat: (absolutePath: string) => baseFs.stat(toRequestedPath(absolutePath)),
      readFileBytes: (absolutePath: string, maxBytes: number, hardLinkPolicy, expected) =>
        baseFs.readFileBytes?.(toRequestedPath(absolutePath), maxBytes, hardLinkPolicy, expected) ??
        Promise.reject(new Error("readFileBytes unavailable")),
    };
    const registry = createDefaultParserRegistry();
    const result = await extractDocument(
      { fs, store, parserRegistry: registry },
      { capsuleId, source, file: { relativePath: "guide.md", sizeBytes: 7 } },
    );
    expect(result.outcome.kind).toBe("persisted");
    if (result.outcome.kind !== "persisted") return;
    expect(result.outcome.document.status).toBe("extracted");
    expect(result.outcome.document.documentPath).toBe("guide.md");
  });

  it("rejects direct extraction for files outside the selected source policy without persisting them", async () => {
    source = addSourceToCapsule(store, capsuleId, {
      id: "src-scoped" as KnowledgeSourceId,
      displayName: "scoped docs",
      tags: [],
      scope: folderScope(ROOT, {
        includeGlobs: ["docs/**"],
        excludeGlobs: ["docs/private/**"],
      }),
    });
    const fs = memoryFs(ROOT, [
      { relativePath: "README.md", content: "# Hidden from scope" },
      { relativePath: "docs/private/secret.md", content: "# Private" },
    ]);
    const registry = createDefaultParserRegistry();

    const outside = await extractDocument(
      { fs, store, parserRegistry: registry },
      { capsuleId, source, file: { relativePath: "README.md", sizeBytes: 19 } },
    );
    const excluded = await extractDocument(
      { fs, store, parserRegistry: registry },
      { capsuleId, source, file: { relativePath: "docs/private/secret.md", sizeBytes: 9 } },
    );

    expect(outside.outcome.kind).toBe("failed");
    expect(excluded.outcome.kind).toBe("failed");
    if (outside.outcome.kind === "failed") expect(outside.outcome.error.code).toBe("INVALID_SCOPE");
    if (excluded.outcome.kind === "failed")
      expect(excluded.outcome.error.code).toBe("INVALID_SCOPE");
    expect(count("documents")).toBe(0);
  });

  it("rejects extraction when the scope root itself was retargeted to a denied locus before this read (#3347)", async () => {
    // Verified exploit class: a lexical source initially admitted as safe (e.g. a symlinked
    // scope root) is retargeted -- via the underlying symlink -- to a denied directory such
    // as ~/.ssh before extractDocument re-resolves its own containment base. A plain
    // realPath(root) only follows the symlink; it never asks whether the resolved target is
    // itself a denied locus, so the retargeted root would otherwise be trusted as the new
    // containment base and the file inside it read.
    // "notes.txt" (not "id_rsa"/".env"/etc.) so the assertion below can only be explained by the
    // ROOT admission -- a denied FILENAME would be rejected earlier, by isSelectedByScope's own
    // isDenied() check, and would not exercise the root-swap fix at all.
    const deniedRoot = "/home/test/.ssh";
    const baseFs = memoryFs(deniedRoot, [
      { relativePath: "notes.txt", content: "id_rsa contents" },
    ]);
    // The scope's lexical root -- and every path lexically beneath it, exactly like a real
    // symlinked directory -- resolves through a symlink that was swapped, between admission and
    // this read, to point at the denied directory. Every stat/byte-read call below must apply
    // the SAME translation a real symlinked mount would (baseFs's own map is keyed under
    // deniedRoot), or a still-lexical requestedAbsolutePath fails for an unrelated ENOENT
    // instead of proving the fix actually stopped a real read.
    const toRealPath = (absolutePath: string): string =>
      absolutePath === ROOT
        ? deniedRoot
        : absolutePath.startsWith(`${ROOT}/`)
          ? `${deniedRoot}/${absolutePath.slice(ROOT.length + 1)}`
          : absolutePath;
    const fs: ReturnType<typeof memoryFs> = {
      ...baseFs,
      realPath: toRealPath,
      stat: (absolutePath: string) => baseFs.stat(toRealPath(absolutePath)),
      readFileBytes: (absolutePath: string, maxBytes: number, hardLinkPolicy, expected) =>
        baseFs.readFileBytes?.(toRealPath(absolutePath), maxBytes, hardLinkPolicy, expected) ??
        Promise.reject(new Error("readFileBytes unavailable")),
    };
    const registry = createDefaultParserRegistry();

    const result = await extractDocument(
      { fs, store, parserRegistry: registry },
      { capsuleId, source, file: { relativePath: "notes.txt", sizeBytes: 15 } },
    );

    expect(result.outcome.kind).toBe("failed");
    if (result.outcome.kind !== "failed") return;
    expect(result.outcome.error.code).toBe("PATH_ESCAPE");
    expect(count("documents")).toBe(1);
    expect(count("document_texts")).toBe(0);
  });

  it("rechecks denied real paths before reading direct extraction targets", async () => {
    const fs = memoryFs(ROOT, [
      {
        relativePath: "docs/link.txt",
        content: "secret",
        realPathOverride: `${ROOT}/.env`,
      },
      { relativePath: ".env", content: "TOKEN=1" },
    ]);
    const registry = createDefaultParserRegistry();

    const result = await extractDocument(
      { fs, store, parserRegistry: registry },
      { capsuleId, source, file: { relativePath: "docs/link.txt", sizeBytes: 6 } },
    );

    expect(result.outcome.kind).toBe("failed");
    if (result.outcome.kind !== "failed") return;
    expect(result.outcome.error.code).toBe("POLICY_DENIED");
    expect(result.outcome.error.message).toBe("resolved file is denied by workspace policy");
    expect(count("documents")).toBe(1);
    expect(count("document_texts")).toBe(0);
  });

  it("allows in-scope symlinks after realpath containment and deny checks pass", async () => {
    const fs = memoryFs(ROOT, [
      {
        relativePath: "docs/link.txt",
        content: "ignored symlink bytes",
        realPathOverride: `${ROOT}/docs/target.txt`,
        isSymbolicLink: true,
      },
      { relativePath: "docs/target.txt", content: "target text" },
    ]);
    const registry = createDefaultParserRegistry();

    const result = await extractDocument(
      { fs, store, parserRegistry: registry },
      { capsuleId, source, file: { relativePath: "docs/link.txt", sizeBytes: 10 } },
    );

    expect(result.outcome.kind).toBe("persisted");
    if (result.outcome.kind !== "persisted") return;
    expect(result.outcome.document.documentPath).toBe("docs/link.txt");
    expect(result.outcome.document.sizeBytes).toBe(
      new TextEncoder().encode("target text").byteLength,
    );
    const row = store._internal.db
      .prepare(
        "SELECT d.size_bytes, dt.normalized_text FROM documents d JOIN document_texts dt ON dt.capsule_id = d.capsule_id AND dt.document_id = d.id WHERE d.capsule_id = :c AND d.id = :d",
      )
      .get({ c: capsuleId, d: result.outcome.document.id }) as
      { readonly normalized_text?: string; readonly size_bytes?: number } | undefined;
    expect(row?.size_bytes).toBe(new TextEncoder().encode("target text").byteLength);
    expect(row?.normalized_text).toBe("target text");
  });

  it("extracts hard-linked direct targets after realpath containment", async () => {
    const fs = memoryFs(ROOT, [
      {
        relativePath: "docs/allowed.txt",
        content: "secret",
        hardLinkCount: 2,
      },
    ]);
    const registry = createDefaultParserRegistry();

    const result = await extractDocument(
      { fs, store, parserRegistry: registry },
      { capsuleId, source, file: { relativePath: "docs/allowed.txt", sizeBytes: 6 } },
    );

    expect(result.outcome.kind).toBe("persisted");
    if (result.outcome.kind !== "persisted") return;
    expect(result.outcome.document.documentPath).toBe("docs/allowed.txt");
    expect(count("documents")).toBe(1);
  });

  it("rejects direct extraction targets when byte reads are shorter than the selected size", async () => {
    const baseFs = memoryFs(ROOT, [{ relativePath: "docs/short.txt", content: "secret" }]);
    const fs: ReturnType<typeof memoryFs> = {
      ...baseFs,
      readFileBytes: async (
        absolutePath: string,
        maxBytes: number,
        hardLinkPolicy,
        expected,
      ): Promise<Uint8Array> => {
        if (baseFs.readFileBytes === undefined) throw new Error("readFileBytes unavailable");
        const bytes = await baseFs.readFileBytes(absolutePath, maxBytes, hardLinkPolicy, expected);
        return bytes.subarray(0, Math.max(0, bytes.byteLength - 1));
      },
    };
    const registry = createDefaultParserRegistry();

    const result = await extractDocument(
      { fs, store, parserRegistry: registry },
      { capsuleId, source, file: { relativePath: "docs/short.txt", sizeBytes: 6 } },
    );

    expect(result.outcome.kind).toBe("failed");
    if (result.outcome.kind !== "failed") return;
    expect(result.outcome.error.code).toBe("READ_FAILED");
    expect(result.outcome.error.message).toBe(
      "readFileBytes returned fewer bytes than the resolved file size",
    );
  });

  it("redacts absolute paths from parser diagnostics before returning and persisting them", async () => {
    const privateRoot = "/Users/victim/work/docs";
    source = addSourceToCapsule(store, capsuleId, {
      id: "src-private" as KnowledgeSourceId,
      displayName: "private docs",
      tags: [],
      scope: folderScope(privateRoot),
    });
    const fs = memoryFs(privateRoot, [{ relativePath: "secret.txt", content: "hidden" }]);
    const adapter: ParserAdapter = {
      capability: {
        parserId: "test-parser",
        parserVersion: "1",
        matches: () => true,
      },
      parse: (input: ParserSelectionInput, options: ParserOptions) => ({
        documentId: input.documentId,
        parser: { parserId: "test-parser", parserVersion: "1" },
        pages: [],
        sections: [],
        units: [],
        diagnostics: [
          {
            severity: "error" as const,
            code: "READ_FAILED",
            message: `failed to parse ${privateRoot}/secret.txt at offset 42`,
            documentId: input.documentId,
          },
        ],
        extractedAt: options.now(),
      }),
    };
    const registry: ParserRegistry = {
      list: () => [adapter],
      resolve: () => ({ kind: "matched", adapter }),
    };
    const result = await extractDocument(
      { fs, store, parserRegistry: registry },
      {
        capsuleId,
        source,
        file: { relativePath: "secret.txt", sizeBytes: 6 },
      },
    );
    expect(result.outcome.kind).toBe("failed");
    if (result.outcome.kind !== "failed") return;
    expect(result.outcome.document.status).toBe("failed");
    expect(result.diagnostics[0]?.message).not.toContain(privateRoot);
    expect(result.diagnostics[0]?.message).toContain("~/secret.txt");

    const documentId = documentIdFor({
      capsuleId,
      sourceId: source.id,
      relativePath: "secret.txt",
    });
    const row = store._internal.db
      .prepare(
        "SELECT message FROM parser_diagnostics WHERE capsule_id = :c AND document_id = :d LIMIT 1",
      )
      .get({ c: capsuleId, d: documentId }) as { readonly message?: string } | undefined;
    expect(row?.message).not.toContain(privateRoot);
    expect(row?.message).toContain("~/secret.txt");
  });

  it("persists a redacted failed row when byte reading fails", async () => {
    const privateRoot = "/Users/victim/work/docs";
    source = addSourceToCapsule(store, capsuleId, {
      id: "src-read-fail" as KnowledgeSourceId,
      displayName: "private docs",
      tags: [],
      scope: folderScope(privateRoot),
    });
    const fs = {
      ...memoryFs(privateRoot, [{ relativePath: "secret.txt", content: "hidden" }]),
      readFileBytes: (_absolutePath: string, _maxBytes: number): Promise<Uint8Array> =>
        Promise.reject(new Error(`${privateRoot}/secret.txt is locked`)),
    };
    const registry = createDefaultParserRegistry();

    const result = await extractDocument(
      { fs, store, parserRegistry: registry },
      {
        capsuleId,
        source,
        file: { relativePath: "secret.txt", sizeBytes: 6 },
      },
    );

    expect(result.outcome.kind).toBe("failed");
    if (result.outcome.kind !== "failed") return;
    expect(result.outcome.error.code).toBe("READ_FAILED");
    expect(result.outcome.error.message).not.toContain(privateRoot);
    expect(count("documents")).toBe(1);
    const row = store._internal.db
      .prepare("SELECT message FROM parser_diagnostics WHERE capsule_id = :c LIMIT 1")
      .get({ c: capsuleId }) as { readonly message?: string } | undefined;
    expect(row?.message).toBe("readFileBytes failed for selected file");
  });

  it("preserves a prior good index across a TRANSIENT re-read failure instead of cascade-deleting it (GRD-010)", async () => {
    const root = "/Users/x/docs";
    source = addSourceToCapsule(store, capsuleId, {
      id: "src-transient" as KnowledgeSourceId,
      displayName: "docs",
      tags: [],
      scope: folderScope(root),
    });
    const registry = createDefaultParserRegistry();
    const file = { relativePath: "guide.txt", sizeBytes: 30 };

    // 1) First extraction succeeds → a good (non-failed) document row + persisted text.
    const okFs = memoryFs(root, [
      { relativePath: "guide.txt", content: "the aurora threshold is 27.4" },
    ]);
    const first = await extractDocument(
      { fs: okFs, store, parserRegistry: registry },
      { capsuleId, source, file },
    );
    expect(first.outcome.kind).toBe("persisted");
    expect(count("documents")).toBe(1);
    expect(count("document_texts")).toBe(1);

    // 2) Incremental refresh: the file is momentarily unreadable (lock / NFS hiccup).
    const failFs = {
      ...memoryFs(root, [{ relativePath: "guide.txt", content: "the aurora threshold is 27.4" }]),
      readFileBytes: (): Promise<Uint8Array> =>
        Promise.reject(new Error(`${root}/guide.txt is locked`)),
    };
    const second = await extractDocument(
      { fs: failFs, store, parserRegistry: registry },
      { capsuleId, source, file },
    );
    expect(second.outcome.kind).toBe("failed");
    if (second.outcome.kind === "failed") expect(second.outcome.error.code).toBe("READ_FAILED");

    // GRD-010: the prior good index SURVIVES — document_texts is NOT cascade-deleted and the
    // document row is NOT overwritten to "failed". (Before the fix, document_texts → 0.)
    expect(count("documents")).toBe(1);
    expect(count("document_texts")).toBe(1);
    const row = store._internal.db
      .prepare("SELECT status FROM documents WHERE capsule_id = :c LIMIT 1")
      .get({ c: capsuleId }) as { readonly status?: string } | undefined;
    expect(row?.status).not.toBe("failed");
  });

  it("keeps a restored failed update across a TRANSIENT re-read failure (#4885 FU-1219-11)", async () => {
    const root = "/Users/x/docs";
    source = addSourceToCapsule(store, capsuleId, {
      id: "src-restored" as KnowledgeSourceId,
      displayName: "docs",
      tags: [],
      scope: folderScope(root),
    });
    const registry = createDefaultParserRegistry();
    const file = { relativePath: "guide.txt", sizeBytes: 30 };
    const okFs = memoryFs(root, [
      { relativePath: "guide.txt", content: "the aurora threshold is 27.4" },
    ]);
    const first = await extractDocument(
      { fs: okFs, store, parserRegistry: registry },
      { capsuleId, source, file },
    );
    expect(first.outcome.kind).toBe("persisted");
    // A failed update put the previous version back and marked it `failed` for repair.
    store._internal.db
      .prepare("UPDATE documents SET status = 'failed' WHERE capsule_id = :c")
      .run({ c: capsuleId });

    const failFs = {
      ...okFs,
      readFileBytes: (): Promise<Uint8Array> =>
        Promise.reject(new Error(`${root}/guide.txt is locked`)),
    };
    const retry = await extractDocument(
      { fs: failFs, store, parserRegistry: registry },
      { capsuleId, source, file },
    );
    expect(retry.outcome.kind).toBe("failed");
    expect(count("document_texts")).toBe(1);
    expect(count("parser_diagnostics")).toBe(0);
  });

  it("converts a throwing parser adapter into a persisted failed extraction", async () => {
    const privateRoot = "/Users/victim/work/docs";
    source = addSourceToCapsule(store, capsuleId, {
      id: "src-throwing" as KnowledgeSourceId,
      displayName: "private docs",
      tags: [],
      scope: folderScope(privateRoot),
    });
    const fs = memoryFs(privateRoot, [{ relativePath: "bad.txt", content: "bad" }]);
    const adapter: ParserAdapter = {
      capability: {
        parserId: "throwing-parser",
        parserVersion: "1",
        matches: () => true,
      },
      parse: () => {
        throw new Error(`boom at ${privateRoot}/bad.txt`);
      },
    };
    const registry: ParserRegistry = {
      list: () => [adapter],
      resolve: () => ({ kind: "matched", adapter }),
    };

    const result = await extractDocument(
      { fs, store, parserRegistry: registry },
      {
        capsuleId,
        source,
        file: { relativePath: "bad.txt", sizeBytes: 3 },
      },
    );

    expect(result.outcome.kind).toBe("failed");
    if (result.outcome.kind !== "failed") return;
    expect(result.outcome.error).toMatchObject({
      code: "PARSER_FAILED",
      message: "parser adapter failed while extracting document",
    });
    expect(result.outcome.error.message).not.toContain(privateRoot);
    expect(count("documents")).toBe(1);
    expect(count("parser_diagnostics")).toBe(1);
  });

  it("converts an async parser rejection into a persisted failed extraction", async () => {
    const fs = memoryFs(ROOT, [{ relativePath: "bad.txt", content: "bad" }]);
    const adapter: AsyncParserAdapter = {
      capability: {
        parserId: "async-throwing-parser",
        parserVersion: "1",
        matches: () => true,
      },
      parse: () => {
        throw new Error("sync path should not run");
      },
      parseAsync: () => Promise.reject(new Error("async parser failed")),
    };
    const registry: ParserRegistry = {
      list: () => [adapter],
      resolve: () => ({ kind: "matched", adapter }),
    };

    const result = await extractDocument(
      { fs, store, parserRegistry: registry },
      {
        capsuleId,
        source,
        file: { relativePath: "bad.txt", sizeBytes: 3 },
      },
    );

    expect(result.outcome.kind).toBe("failed");
    if (result.outcome.kind !== "failed") return;
    expect(result.outcome.error.code).toBe("PARSER_FAILED");
    expect(count("documents")).toBe(1);
    expect(count("parser_diagnostics")).toBe(1);
  });
});

describe("documentIdFor", () => {
  it("returns a stable id for the same (capsule, source, path) tuple", () => {
    const a = documentIdFor({
      capsuleId,
      sourceId: source.id,
      relativePath: "README.md",
    });
    const b = documentIdFor({
      capsuleId,
      sourceId: source.id,
      relativePath: "README.md",
    });
    expect(a).toBe(b);
  });

  it("encodes # in relativePath so a file named 'a#u0.md' does not collide with a parsed_unit suffix", () => {
    // A file literally named 'a#u0.md' must produce a document ID that does NOT
    // equal the parsed_unit id `<docId>#u0` derived from a different document 'a.md'.
    const hashFile = documentIdFor({ capsuleId, sourceId: source.id, relativePath: "a#u0.md" });
    const otherDoc = documentIdFor({ capsuleId, sourceId: source.id, relativePath: "a.md" });
    const unitId = `${String(otherDoc)}#u0`;
    expect(hashFile).not.toBe(unitId);
    // Also verify the # is encoded in the id (not raw).
    expect(String(hashFile)).toContain("%23");
  });

  it("escapes %, #, and : so distinct source/path tuples cannot collide", () => {
    const hashPath = documentIdFor({
      capsuleId,
      sourceId: source.id,
      relativePath: "a#u0.md",
    });
    const percentPath = documentIdFor({
      capsuleId,
      sourceId: source.id,
      relativePath: "a%23u0.md",
    });
    const sourceColon = documentIdFor({
      capsuleId,
      sourceId: "src:x" as KnowledgeSourceId,
      relativePath: "y.md",
    });
    const pathColon = documentIdFor({
      capsuleId,
      sourceId: "src" as KnowledgeSourceId,
      relativePath: "x:y.md",
    });

    expect(hashPath).not.toBe(percentPath);
    expect(sourceColon).not.toBe(pathColon);
    expect(String(percentPath)).toContain("%25");
    expect(String(sourceColon)).toContain("src%3Ax");
    expect(String(pathColon)).toContain("x%3Ay.md");
  });
});

describe("extractDocument — Windows separator normalisation", () => {
  it("passes the realpath containment gate when WorkspaceFs.realPath returns Windows-style paths", async () => {
    // realPathOverride simulates a Windows realPath that returns backslash paths.
    const fs = memoryFs(ROOT, [
      {
        relativePath: "docs/guide.md",
        content: "# Guide",
        // Simulate Windows realPath returning backslash-normalised absolute path.
        realPathOverride: ROOT.replace(/\//g, "\\") + "\\docs\\guide.md",
      },
    ]);
    const registry = createDefaultParserRegistry();
    const result = await extractDocument(
      { fs, store, parserRegistry: registry },
      {
        capsuleId,
        source,
        file: { relativePath: "docs/guide.md", sizeBytes: 7 },
      },
    );
    // Must NOT be rejected as PATH_ESCAPE; containment check must pass after normalisation.
    expect(result.outcome.kind).not.toBe("failed");
    if (result.outcome.kind === "failed") {
      // Provide diagnostic info if the test fails.
      expect(result.outcome.error.code).not.toBe("PATH_ESCAPE");
    }
  });

  it("normalizes direct extraction relative paths before minting document ids", async () => {
    const fs = memoryFs(ROOT, [{ relativePath: "docs/guide.md", content: "# Guide" }]);
    const registry = createDefaultParserRegistry();

    const first = await extractDocument(
      { fs, store, parserRegistry: registry },
      {
        capsuleId,
        source,
        file: { relativePath: "docs\\guide.md", sizeBytes: 7 },
      },
    );
    const second = await extractDocument(
      { fs, store, parserRegistry: registry },
      {
        capsuleId,
        source,
        file: { relativePath: "docs/guide.md", sizeBytes: 7 },
      },
    );

    expect(first.outcome.kind).toBe("persisted");
    expect(second.outcome.kind).toBe("skipped");
    if (first.outcome.kind !== "persisted" || second.outcome.kind !== "skipped") return;
    expect(first.outcome.document.id).toBe(second.outcome.document.id);
    expect(first.outcome.document.documentPath).toBe("docs/guide.md");
    expect(count("documents")).toBe(1);
  });
});
