import { describe, expect, it } from "vitest";

import { buildParserOptions } from "./registry.js";
import {
  PDF_MAGIC,
  PDF_TEXT_LAYER,
  buildTextPdf,
  selectionFromBytes,
} from "./parser-test-fixtures.js";
import {
  extractPages,
  isPdfProtectionFailure,
  pdfParser,
  type PdfDocumentLike,
  type PdfTextContentChunk,
} from "./pdf-parser.js";

it.each([
  ["UnknownErrorException", "Unknown crypto method", true],
  ["UnknownErrorException", "FormatError: Unknown crypto method", true],
  ["UnknownErrorException", "Unknown crypto method in /tmp/input.pdf", false],
  ["Error", "Unknown crypto method", false],
  ["UnknownErrorException", "", false],
] as const)("checks the PDF engine error %s with message %s", (name, message, protectedFile) => {
  expect(isPdfProtectionFailure(Object.assign(new Error(message), { name }))).toBe(protectedFile);
});

const PDF_TEXT_LAYER_PARSE_TIMEOUT_MS = 15_000;

function textPage(text: string, onCancel?: () => void): ReturnType<PdfDocumentLike["getPage"]> {
  return Promise.resolve({
    streamTextContent: () =>
      new ReadableStream<PdfTextContentChunk>({
        start: (controller): void => {
          if (text.length > 0) {
            controller.enqueue({
              items: text.split(" ").map((str) => ({ str })),
            });
          }
          controller.close();
        },
        ...(onCancel !== undefined ? { cancel: onCancel } : {}),
      }),
  });
}

function positionedPage(
  items: readonly PdfTextContentChunk["items"][number][],
): ReturnType<PdfDocumentLike["getPage"]> {
  return Promise.resolve({
    streamTextContent: () =>
      new ReadableStream<PdfTextContentChunk>({
        start: (controller): void => {
          controller.enqueue({ items });
          controller.close();
        },
      }),
  });
}

function fakePdf(
  pageTexts: readonly string[],
  labels?: readonly (string | null)[],
): PdfDocumentLike {
  return {
    numPages: pageTexts.length,
    getPage: (pageNumber) => textPage(pageTexts[pageNumber - 1] ?? ""),
    ...(labels === undefined ? {} : { getPageLabels: () => Promise.resolve(labels) }),
  };
}

describe("pdfParser", () => {
  it("matches PDF extension and magic bytes", () => {
    expect(pdfParser.capability.matches(selectionFromBytes(PDF_MAGIC, { extension: "pdf" }))).toBe(
      true,
    );
  });

  it(
    "extracts page text from a text-layer PDF",
    async () => {
      const result = await pdfParser.parseAsync(
        selectionFromBytes(PDF_TEXT_LAYER, { extension: "pdf", mediaType: "application/pdf" }),
        buildParserOptions(),
      );
      expect(result.parser.parserId).toBe("pdf");
      expect(result.parser.dependencyVersions).toEqual([
        { packageName: "pdfjs-dist", version: "6.0.227" },
        { packageName: "@napi-rs/canvas", version: "1.0.0" },
      ]);
      expect(result.pages).toHaveLength(1);
      expect(result.units[0]).toMatchObject({ kind: "page", pageNumber: 1 });
      expect("normalizedText" in result ? result.normalizedText : undefined).toContain("Hello PDF");
      expect(result.diagnostics).toEqual([]);
    },
    PDF_TEXT_LAYER_PARSE_TIMEOUT_MS,
  );

  // Lab walk 2026-11-29: a small attached PDF arrives as a Node Buffer, a view into a larger pooled
  // ArrayBuffer; `Buffer#slice` shares that memory, so pdfjs read the whole pool and reported the
  // document as malformed.
  it(
    "reads a PDF handed over as a view into a larger buffer",
    async () => {
      const pool = Buffer.alloc(PDF_TEXT_LAYER.byteLength + 4_096, 0x20);
      Buffer.from(PDF_TEXT_LAYER).copy(pool, 1_024);
      const view = pool.subarray(1_024, 1_024 + PDF_TEXT_LAYER.byteLength);
      const result = await pdfParser.parseAsync(
        selectionFromBytes(view, { extension: "pdf", mediaType: "application/pdf" }),
        buildParserOptions(),
      );
      expect(result.diagnostics).toEqual([]);
      expect("normalizedText" in result ? result.normalizedText : undefined).toContain("Hello PDF");
      expect(view.equals(Buffer.from(PDF_TEXT_LAYER))).toBe(true);
    },
    PDF_TEXT_LAYER_PARSE_TIMEOUT_MS,
  );

  describe("real documents", () => {
    const PDF_INPUT = { extension: "pdf", mediaType: "application/pdf" } as const;
    const parsePdf = (
      bytes: Uint8Array,
      overrides: Parameters<typeof buildParserOptions>[0] = {},
    ): ReturnType<typeof pdfParser.parseAsync> =>
      pdfParser.parseAsync(selectionFromBytes(bytes, PDF_INPUT), buildParserOptions(overrides));

    const textOf = (result: Awaited<ReturnType<typeof parsePdf>>): string =>
      "normalizedText" in result && typeof result.normalizedText === "string"
        ? result.normalizedText
        : "";

    it(
      "extracts every page of a multi-page text PDF in page order with page provenance",
      async () => {
        const pages = ["Alpha clause one", "Bravo (clause) two", "Charlie clause three"];
        const result = await parsePdf(buildTextPdf(pages));
        const text = textOf(result);

        expect(result.diagnostics).toEqual([]);
        expect(result.pages.map((page) => page.pageNumber)).toEqual([1, 2, 3]);
        expect(result.units.map((unit) => unit.kind)).toEqual(["page", "page", "page"]);
        expect(text).toBe(pages.join("\n\n"));
        for (const [index, page] of result.pages.entries()) {
          expect(text.slice(page.characterStart, page.characterEnd)).toBe(pages[index]);
        }
      },
      PDF_TEXT_LAYER_PARSE_TIMEOUT_MS,
    );

    it(
      "keeps provenance for a blank page between text pages",
      async () => {
        const result = await parsePdf(buildTextPdf(["First", "", "Third"]));
        const text = textOf(result);

        expect(result.pages.map((page) => page.pageNumber)).toEqual([1, 2, 3]);
        expect(text).toBe("First\n\nThird");
        expect(result.pages[1]?.characterEnd).toBe(result.pages[1]?.characterStart);
        expect(result.diagnostics).toEqual([]);
      },
      PDF_TEXT_LAYER_PARSE_TIMEOUT_MS,
    );

    it(
      "stops a multi-page PDF at maxUnitsPerDocument and discloses the truncation",
      async () => {
        const result = await parsePdf(buildTextPdf(["One", "Two", "Three", "Four"]), {
          maxUnitsPerDocument: 2,
        });
        const text = textOf(result);

        expect(result.pages.map((page) => page.pageNumber)).toEqual([1, 2]);
        expect(text).not.toContain("Three");
        expect(result.diagnostics.map((entry) => entry.code)).toContain("UNIT_LIMIT_REACHED");
      },
      PDF_TEXT_LAYER_PARSE_TIMEOUT_MS,
    );

    it(
      "refuses a password-protected PDF with the closed encrypted code and no text",
      async () => {
        const result = await parsePdf(buildTextPdf(["Secret clause"], { encrypted: true }));

        expect(result.diagnostics).toEqual([
          {
            code: "ENCRYPTED_PDF",
            message: "pdf parser rejected encrypted document",
            documentId: result.documentId,
            severity: "error",
          },
        ]);
        expect(result.pages).toEqual([]);
        expect(result.units).toEqual([]);
        expect("normalizedText" in result).toBe(false);
        expect(JSON.stringify(result)).not.toContain("Secret clause");
      },
      PDF_TEXT_LAYER_PARSE_TIMEOUT_MS,
    );

    it.each([false, true])(
      "refuses a protection the engine meets only at a page (dated pages: %s)",
      async (datedPages) => {
        const result = await parsePdf(
          buildTextPdf(["Secret clause"], { encrypted: "unknown-crypt-filter", datedPages }),
        );

        expect(result.diagnostics.map((entry) => entry.code)).toEqual(["ENCRYPTED_PDF"]);
        expect(result.pages).toEqual([]);
        expect(JSON.stringify(result)).not.toContain("Secret clause");
      },
      PDF_TEXT_LAYER_PARSE_TIMEOUT_MS,
    );

    it("refuses an oversized PDF before opening it", async () => {
      const bytes = buildTextPdf(["Within the file"]);
      const result = await parsePdf(bytes, { maxBytes: bytes.byteLength - 1 });

      expect(result.diagnostics.map((entry) => entry.code)).toEqual(["OVERSIZED_FILE"]);
      expect(result.pages).toEqual([]);
    });

    it("rejects an empty file as malformed", async () => {
      const result = await parsePdf(new Uint8Array());

      expect(result.diagnostics.map((entry) => entry.code)).toEqual(["MALFORMED_INPUT"]);
      expect(result.units).toEqual([]);
    });
  });

  it("reports malformed PDF bytes safely", async () => {
    const result = await pdfParser.parseAsync(
      selectionFromBytes(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00]), {
        extension: "pdf",
        mediaType: "application/pdf",
      }),
      buildParserOptions(),
    );
    expect(result.diagnostics[0]?.code).toBe("MALFORMED_INPUT");
    expect(result.diagnostics[0]?.message).toBe(
      "pdf parser rejected malformed or unsupported document",
    );
  });

  it("emits provenance for empty pages and preserves PDF page labels", async () => {
    const input = selectionFromBytes(PDF_MAGIC, {
      extension: "pdf",
      mediaType: "application/pdf",
    });
    const result = await extractPages(
      fakePdf(["front", "", "body", "tail"], ["i", "ii", "1", "2"]),
      input,
      buildParserOptions({ now: () => 0 }),
      0,
    );

    expect(result.pages.map((page) => [page.pageNumber, page.pageLabel])).toEqual([
      [1, "i"],
      [2, "ii"],
      [3, "1"],
      [4, "2"],
    ]);
    expect(result.pages[1]).toMatchObject({ characterStart: 5, characterEnd: 5 });
    expect(result.normalizedText).toBe("front\n\nbody\n\ntail");
  });

  it("keeps page provenance when an individual page fails to load", async () => {
    const input = selectionFromBytes(PDF_MAGIC, {
      extension: "pdf",
      mediaType: "application/pdf",
    });
    const doc: PdfDocumentLike = {
      numPages: 3,
      getPage: (pageNumber) =>
        pageNumber === 2
          ? Promise.reject(new Error("bad page"))
          : textPage(`page ${String(pageNumber)}`),
    };

    const result = await extractPages(doc, input, buildParserOptions({ now: () => 0 }), 0);

    expect(result.pages.map((page) => page.pageNumber)).toEqual([1, 2, 3]);
    expect(result.pages[1]).toMatchObject({ characterStart: 6, characterEnd: 6 });
    expect(result.normalizedText).toBe("page 1\n\npage 3");
    expect(result.diagnostics[0]).toMatchObject({
      code: "PAGE_PARSE_FAILED",
      pageNumber: 2,
      severity: "warning",
    });
  });

  it("stops streamed text extraction at maxObjectsPerDocument without cancelling pdfjs streams", async () => {
    const input = selectionFromBytes(PDF_MAGIC, {
      extension: "pdf",
      mediaType: "application/pdf",
    });
    let cancelled = false;
    const doc: PdfDocumentLike = {
      numPages: 1,
      getPage: () =>
        Promise.resolve({
          streamTextContent: () =>
            new ReadableStream<PdfTextContentChunk>({
              start: (controller): void => {
                controller.enqueue({ items: [{ str: "one" }, { str: "two" }] });
              },
              cancel: (): void => {
                cancelled = true;
              },
            }),
        }),
    };

    const result = await extractPages(
      doc,
      input,
      buildParserOptions({ maxObjectsPerDocument: 1, now: () => 0 }),
      0,
    );

    expect(result.pages).toHaveLength(1);
    expect(result.units).toHaveLength(1);
    expect(result.normalizedText).toBe("one");
    expect(result.diagnostics[0]).toMatchObject({
      code: "OBJECT_LIMIT_REACHED",
      severity: "error",
    });
    expect(cancelled).toBe(false);
  });

  it("removes repeated page rows with a body-free count and builds sections", async () => {
    const input = selectionFromBytes(PDF_MAGIC, {
      extension: "pdf",
      mediaType: "application/pdf",
    });
    const line = (str: string, y: number, height = 10): PdfTextContentChunk["items"][number] => ({
      str,
      transform: [height, 0, 0, height, 50, y],
      width: str.length * 5,
      height,
      fontName: height === 10 ? "body" : "heading",
    });
    const doc: PdfDocumentLike = {
      numPages: 3,
      getPage: (pageNumber) =>
        positionedPage([
          line("Vertraulich: Lastenheft Muster", 800),
          line(`Kapitel ${String(pageNumber)}`, 760, 16),
          line(`Text der Seite ${String(pageNumber)} eins`, 730),
          line(`Text der Seite ${String(pageNumber)} zwei`, 718),
          line(`Text der Seite ${String(pageNumber)} drei`, 706),
          line(`Seite ${String(pageNumber)} von 3`, 40),
        ]),
    };

    const result = await extractPages(doc, input, buildParserOptions({ now: () => 0 }), 0);

    expect(result.normalizedText).not.toContain("Vertraulich");
    expect(result.normalizedText).not.toContain("von 3");
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "PDF_PAGE_FURNITURE_REMOVED",
        message: "pdf parser removed 6 repeated page header or footer rows",
        severity: "info",
      }),
    ]);
    expect(result.sections.map(({ sectionPath }) => sectionPath)).toEqual([
      ["Kapitel 1"],
      ["Kapitel 2"],
      ["Kapitel 3"],
    ]);
    const second = result.sections[1];
    expect(result.normalizedText?.slice(second?.characterStart, second?.characterEnd)).toBe(
      "Kapitel 2\n\nText der Seite 2 eins\nText der Seite 2 zwei\nText der Seite 2 drei\n\n",
    );
  });

  it("orders simple two-column positioned text by column and normalizes ligatures", async () => {
    const input = selectionFromBytes(PDF_MAGIC, {
      extension: "pdf",
      mediaType: "application/pdf",
    });
    const doc: PdfDocumentLike = {
      numPages: 1,
      getPage: () =>
        positionedPage([
          { str: "Left 1", transform: [1, 0, 0, 1, 50, 700] },
          { str: "Right 1", transform: [1, 0, 0, 1, 350, 700] },
          { str: "Left \ufb01le", transform: [1, 0, 0, 1, 50, 680] },
          { str: "Right 2", transform: [1, 0, 0, 1, 350, 680] },
        ]),
    };

    const result = await extractPages(doc, input, buildParserOptions({ now: () => 0 }), 0);

    expect(result.normalizedText).toBe("Left 1\nLeft file\nRight 1\nRight 2");
  });
});
