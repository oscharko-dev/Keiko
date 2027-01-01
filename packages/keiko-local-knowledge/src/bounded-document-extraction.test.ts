import { describe, expect, it } from "vitest";
import { CancelledError } from "@oscharko-dev/keiko-security";

import {
  extractBoundedDocumentText,
  type BoundedDocumentExtractionOptions,
} from "./bounded-document-extraction.js";
import { buildDocx, documentXml, textPara } from "./parsers/docx-test-fixtures.js";
import {
  DOCX_SIMPLE,
  PDF_TEXT_LAYER,
  PDF_NO_TEXT_LAYER,
  XLSX_SIMPLE,
  encode,
} from "./parsers/parser-test-fixtures.js";
import { buildPptx, paragraphXml, shapeXml, slidePartXml } from "./parsers/pptx-test-fixtures.js";
import { buildWorkbook, inlineCell, rowXml, sheetXml } from "./parsers/xlsx-workbook-fixtures.js";

const PDF_PARSE_TIMEOUT_MS = 15_000;

function options(
  overrides: Partial<BoundedDocumentExtractionOptions> = {},
): BoundedDocumentExtractionOptions {
  return {
    maxInputBytes: 2 * 1024 * 1024,
    maxOutputBytes: 32 * 1024,
    maxUnits: 5_000,
    timeoutMs: 5_000,
    now: () => 0,
    ...overrides,
  };
}

// A Compound File Binary (OLE2) header — the container shape of a password-protected OOXML file.
const DOCX_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const PPTX_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

const CFB_HEADER = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00]);

const REPEATED_TEXT = "A".repeat(400_000);
const REPEATED_DOCX = buildDocx({ document: documentXml(textPara(REPEATED_TEXT)) });
const REPEATED_XLSX = buildWorkbook({
  sheets: [{ name: "S", xml: sheetXml(rowXml(1, inlineCell("A1", REPEATED_TEXT))) }],
});
const REPEATED_PPTX = buildPptx([
  {
    file: "slide1.xml",
    relationshipId: "rId2",
    xml: slidePartXml(shapeXml("body", paragraphXml(REPEATED_TEXT))),
  },
]);

describe("extractBoundedDocumentText", () => {
  it("extracts DOCX text", async () => {
    const result = await extractBoundedDocumentText(
      { bytes: DOCX_SIMPLE, extension: "docx" },
      options(),
    );
    expect(result.outcome).toBe("extracted");
    expect(result.format).toBe("docx");
    expect(result.text).toContain("Policy");
    expect(result.extractedBytes).toBeGreaterThan(0);
    expect(result.truncated).toBe(false);
  });

  // Owner decision 2026-11-29: a PowerPoint deck a person attaches reaches the model as its text.
  it.each([[{ extension: "pptx" }], [{ extension: "", mediaType: PPTX_MEDIA_TYPE }]])(
    "extracts PowerPoint slide text by %o",
    async (named) => {
      const bytes = buildPptx([
        {
          file: "slide1.xml",
          relationshipId: "rId2",
          xml: slidePartXml(shapeXml("title", paragraphXml("Quarterly results"))),
        },
      ]);
      const result = await extractBoundedDocumentText({ bytes, ...named }, options());
      expect(result.outcome).toBe("extracted");
      expect(result.format).toBe("pptx");
      expect(result.text).toContain("Quarterly results");
    },
  );

  it("extracts XLSX sheet text", async () => {
    const result = await extractBoundedDocumentText(
      { bytes: XLSX_SIMPLE, extension: "xlsx" },
      options(),
    );
    expect(result.outcome).toBe("extracted");
    expect(result.format).toBe("xlsx");
    expect(result.text).toContain("Controls");
    expect(result.text).toContain("Control-17");
  });

  it(
    "extracts text-layer PDF text",
    async () => {
      const result = await extractBoundedDocumentText(
        { bytes: PDF_TEXT_LAYER, extension: "pdf", mediaType: "application/pdf" },
        options({ timeoutMs: PDF_PARSE_TIMEOUT_MS }),
      );
      expect(result.outcome).toBe("extracted");
      expect(result.format).toBe("pdf");
      expect(result.text).toContain("Hello PDF");
    },
    PDF_PARSE_TIMEOUT_MS + 5_000,
  );

  it(
    "reports no-text-layer for a scanned (image-only) PDF",
    async () => {
      const result = await extractBoundedDocumentText(
        { bytes: PDF_NO_TEXT_LAYER, extension: "pdf", mediaType: "application/pdf" },
        options({ timeoutMs: PDF_PARSE_TIMEOUT_MS }),
      );
      expect(result.outcome).toBe("no-text-layer");
      expect(result.format).toBe("pdf");
      expect(result.text).toBe("");
    },
    PDF_PARSE_TIMEOUT_MS + 5_000,
  );

  it("resolves format from media type when the extension is unknown", async () => {
    const result = await extractBoundedDocumentText(
      {
        bytes: DOCX_SIMPLE,
        extension: "",
        mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      },
      options(),
    );
    expect(result.outcome).toBe("extracted");
    expect(result.format).toBe("docx");
  });

  it("normalizes an extension that carries a leading dot", async () => {
    const result = await extractBoundedDocumentText(
      { bytes: DOCX_SIMPLE, extension: ".DOCX" },
      options(),
    );
    expect(result.outcome).toBe("extracted");
    expect(result.format).toBe("docx");
  });

  it("reports unsupported-format for legacy .doc", async () => {
    const result = await extractBoundedDocumentText(
      { bytes: encode("legacy binary word doc"), extension: "doc" },
      options(),
    );
    expect(result.outcome).toBe("unsupported-format");
    expect(result.format).toBeUndefined();
    expect(result.text).toBe("");
  });

  it("reports unsupported-format for an unknown extension and media type", async () => {
    const result = await extractBoundedDocumentText(
      { bytes: encode("plain"), extension: "png", mediaType: "image/png" },
      options(),
    );
    expect(result.outcome).toBe("unsupported-format");
    expect(result.format).toBeUndefined();
  });

  it("reports oversized before invoking the parser", async () => {
    const result = await extractBoundedDocumentText(
      { bytes: DOCX_SIMPLE, extension: "docx" },
      options({ maxInputBytes: 4 }),
    );
    expect(result.outcome).toBe("oversized");
    expect(result.format).toBe("docx");
    expect(result.text).toBe("");
  });

  // FU-1223-01.3: a valid document of repeated content deflates beyond 100:1.
  describe.each([
    ["docx", REPEATED_DOCX],
    ["xlsx", REPEATED_XLSX],
    ["pptx", REPEATED_PPTX],
  ])("a highly compressed %s", (extension, bytes) => {
    it("is read", async () => {
      expect(REPEATED_TEXT.length / bytes.byteLength).toBeGreaterThan(100);
      const result = await extractBoundedDocumentText(
        { bytes, extension },
        options({ maxOutputBytes: 1024 * 1024 }),
      );
      expect(result.outcome).toBe("extracted");
      expect(result.text).toContain(REPEATED_TEXT);
    });

    it("is named oversized, neither malformed nor empty, above the size ceiling", async () => {
      const result = await extractBoundedDocumentText(
        { bytes, extension },
        options({ maxInputBytes: bytes.byteLength }),
      );
      expect(result.outcome).toBe("oversized");
      expect(result.diagnostics.map((entry) => entry.code)).toEqual(["OVERSIZED_FILE"]);
    });
  });

  it("reports encrypted for a CFB-wrapped (password-protected) DOCX", async () => {
    const result = await extractBoundedDocumentText(
      { bytes: CFB_HEADER, extension: "docx" },
      options(),
    );
    expect(result.outcome).toBe("encrypted");
    expect(result.format).toBe("docx");
  });

  it("reports encrypted for a CFB-wrapped (password-protected) XLSX", async () => {
    const result = await extractBoundedDocumentText(
      { bytes: CFB_HEADER, extension: "xlsx" },
      options(),
    );
    expect(result.outcome).toBe("encrypted");
    expect(result.format).toBe("xlsx");
  });

  it("does not apply CFB encryption detection to PDFs", async () => {
    // A CFB header with a .pdf extension is not a valid PDF; it must degrade to malformed, never
    // be misreported as encrypted (the encryption pre-check is OOXML-only).
    const result = await extractBoundedDocumentText(
      { bytes: CFB_HEADER, extension: "pdf", mediaType: "application/pdf" },
      options(),
    );
    expect(result.outcome).toBe("malformed");
    expect(result.format).toBe("pdf");
  });

  it("reports malformed for corrupt DOCX bytes", async () => {
    const result = await extractBoundedDocumentText(
      { bytes: encode("this is definitely not a zip container"), extension: "docx" },
      options(),
    );
    expect(result.outcome).toBe("malformed");
    expect(result.format).toBe("docx");
  });

  it("preserves caller cancellation instead of reporting a parser timeout", async () => {
    await expect(
      extractBoundedDocumentText(
        { bytes: DOCX_SIMPLE, extension: "docx" },
        options({ signal: AbortSignal.abort() }),
      ),
    ).rejects.toBeInstanceOf(CancelledError);
  });

  it("reports empty when the output cap admits no text", async () => {
    const result = await extractBoundedDocumentText(
      { bytes: DOCX_SIMPLE, extension: "docx" },
      options({ maxOutputBytes: 0 }),
    );
    expect(result.outcome).toBe("empty");
    expect(result.format).toBe("docx");
    expect(result.text).toBe("");
  });

  it("truncates extracted text to the output byte cap", async () => {
    const result = await extractBoundedDocumentText(
      { bytes: DOCX_SIMPLE, extension: "docx" },
      options({ maxOutputBytes: 8 }),
    );
    expect(result.outcome).toBe("extracted");
    expect(result.truncated).toBe(true);
    expect(result.extractedBytes).toBeLessThanOrEqual(8);
    expect(result.extractedBytes).toBeGreaterThan(0);
  });

  // Issue #2637: the `html` binding exists so governed research egress projects a fetched public
  // page through this same hardened scanner instead of growing a second tag stripper.
  it("extracts visible HTML text and drops script, style, and comment bodies", async () => {
    const page = encode(
      [
        "<html><head><style>a{content:'STYLE_X'}</style><title>Guide</title></head><body>",
        "<!-- COMMENT_X -->",
        "<script>var s='SCRIPT_X';</script>",
        "<p>visible prose</p>",
        "</body></html>",
      ].join(""),
    );

    const result = await extractBoundedDocumentText({ bytes: page, extension: "html" }, options());

    expect(result.outcome).toBe("extracted");
    expect(result.format).toBe("html");
    expect(result.text).toContain("visible prose");
    for (const hidden of ["STYLE_X", "COMMENT_X", "SCRIPT_X", "<p>"]) {
      expect(result.text).not.toContain(hidden);
    }
  });

  it("resolves HTML by extension alias and by media type", async () => {
    const page = encode("<html><body><p>alias prose</p></body></html>");

    for (const input of [
      { bytes: page, extension: "htm" },
      { bytes: page, extension: "", mediaType: "text/html" },
      { bytes: page, extension: "", mediaType: "application/xhtml+xml" },
      // A real Content-Type header carries parameters; the resolver matches on the essence.
      { bytes: page, extension: "", mediaType: "text/html; charset=utf-8" },
      { bytes: page, extension: "", mediaType: "TEXT/HTML ;charset=UTF-8" },
    ]) {
      const result = await extractBoundedDocumentText(input, options());
      expect(result.format).toBe("html");
      expect(result.text).toContain("alias prose");
    }
  });

  it("reports an HTML page with no visible text as empty rather than leaking its markup", async () => {
    const result = await extractBoundedDocumentText(
      { bytes: encode("<html><body><script>hidden()</script></body></html>"), extension: "html" },
      options(),
    );

    expect(result.outcome).toBe("empty");
    expect(result.text).toBe("");
  });

  it("clamps oversized HTML to the output cap", async () => {
    const result = await extractBoundedDocumentText(
      { bytes: encode(`<p>${"prose ".repeat(2_000)}</p>`), extension: "html" },
      options({ maxOutputBytes: 64 }),
    );

    expect(result.outcome).toBe("extracted");
    expect(result.truncated).toBe(true);
    expect(result.extractedBytes).toBeLessThanOrEqual(64);
  });

  it("resolves a parameterized media type for the office and pdf bindings too", async () => {
    // The exact-equality compare this replaced missed these as well; the fix is at the resolver, not
    // on the html branch alone.
    for (const [mediaType, format] of [
      ["application/pdf; charset=binary", "pdf"],
      [`${DOCX_MEDIA_TYPE}; name=report.docx`, "docx"],
    ] as const) {
      const result = await extractBoundedDocumentText(
        { bytes: encode("irrelevant"), extension: "", mediaType },
        options(),
      );
      expect(result.format).toBe(format);
      expect(result.outcome).not.toBe("unsupported-format");
    }
  });

  // Qodo/CodeRabbit #2646: the scan loop consults the deadline only when a block is emitted, so an
  // input with many scan events and almost no flushes could run past `timeoutMs`. The clock is
  // injected: the first call establishes `startedAt`, every later call is past the deadline, so the
  // cooperative check must trip deterministically rather than on wall-clock luck.
  it("honours the deadline on a tag-dense page that emits almost no blocks", async () => {
    let calls = 0;
    const now = (): number => (calls++ === 0 ? 0 : 10_000);

    const result = await extractBoundedDocumentText(
      { bytes: encode('<div class="x" data-y="z">'.repeat(60_000)), extension: "html" },
      options({ timeoutMs: 1_000, now }),
    );

    expect(result.diagnostics.map((d) => d.code)).toContain("PARSER_TIMEOUT");
    expect(result.outcome).toBe("timed-out");
  });

  // A stopped scan records WHY it stopped exactly once. The trailing text keeps a pending block
  // OPEN when the deadline trips, so the final unconditional `flushBlock` would re-evaluate the same
  // limit and emit a duplicate — the invariant the cooperative scan-loop check broke (#2646 review).
  it("records the timeout once when the deadline trips with a block still open", async () => {
    let calls = 0;
    const now = (): number => (calls++ === 0 ? 0 : 10_000);

    const result = await extractBoundedDocumentText(
      {
        bytes: encode(
          `<p>visible prose</p>${'<div class="x" data-y="z">'.repeat(60_000)}trailing text`,
        ),
        extension: "html",
      },
      options({ timeoutMs: 1_000, now }),
    );

    const codes = result.diagnostics.map((d) => d.code);
    expect(codes.filter((code) => code === "PARSER_TIMEOUT")).toHaveLength(1);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it("keeps diagnostics free of absolute filesystem paths", async () => {
    const result = await extractBoundedDocumentText(
      { bytes: encode("corrupt"), extension: "docx" },
      options(),
    );
    const serialized = JSON.stringify(result.diagnostics);
    expect(serialized).not.toMatch(/\/(Users|home|var|tmp)\//);
  });
});
