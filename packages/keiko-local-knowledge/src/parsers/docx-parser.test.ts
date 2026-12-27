import { describe, expect, it } from "vitest";
import { Buffer } from "node:buffer";
import { deflateRawSync } from "node:zlib";

import { buildParserOptions } from "./registry.js";
import {
  DOCX_SIMPLE,
  DOCX_WITH_PREAMBLE,
  oleEncryptedPackage,
  selectionFromBytes,
} from "./parser-test-fixtures.js";
import { docxParser } from "./docx-parser.js";

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      const mask = -(crc & 1);
      crc = (crc >>> 1) ^ (0xedb88320 & mask);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zipDocumentXml(xml: string): Uint8Array {
  const filename = Buffer.from("word/document.xml", "utf8");
  const raw = Buffer.from(xml, "utf8");
  const compressed = deflateRawSync(raw);
  const checksum = crc32(raw);
  const localHeader = Buffer.alloc(30);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(0, 6);
  localHeader.writeUInt16LE(8, 8);
  localHeader.writeUInt32LE(0, 10);
  localHeader.writeUInt32LE(checksum, 14);
  localHeader.writeUInt32LE(compressed.byteLength, 18);
  localHeader.writeUInt32LE(raw.byteLength, 22);
  localHeader.writeUInt16LE(filename.byteLength, 26);

  const centralOffset = localHeader.byteLength + filename.byteLength + compressed.byteLength;
  const centralHeader = Buffer.alloc(46);
  centralHeader.writeUInt32LE(0x02014b50, 0);
  centralHeader.writeUInt16LE(20, 4);
  centralHeader.writeUInt16LE(20, 6);
  centralHeader.writeUInt16LE(0, 8);
  centralHeader.writeUInt16LE(8, 10);
  centralHeader.writeUInt32LE(0, 12);
  centralHeader.writeUInt32LE(checksum, 16);
  centralHeader.writeUInt32LE(compressed.byteLength, 20);
  centralHeader.writeUInt32LE(raw.byteLength, 24);
  centralHeader.writeUInt16LE(filename.byteLength, 28);

  const centralSize = centralHeader.byteLength + filename.byteLength;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(centralOffset, 16);

  return Uint8Array.from(
    Buffer.concat([localHeader, filename, compressed, centralHeader, filename, end]),
  );
}

function zipDocxEntries(
  entries: readonly { readonly name: string; readonly content: string }[],
): Uint8Array {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let localOffset = 0;
  for (const entry of entries) {
    const filename = Buffer.from(entry.name, "utf8");
    const raw = Buffer.from(entry.content, "utf8");
    const compressed = deflateRawSync(raw);
    const checksum = crc32(raw);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt32LE(0, 10);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.byteLength, 18);
    localHeader.writeUInt32LE(raw.byteLength, 22);
    localHeader.writeUInt16LE(filename.byteLength, 26);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt32LE(0, 12);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.byteLength, 20);
    centralHeader.writeUInt32LE(raw.byteLength, 24);
    centralHeader.writeUInt16LE(filename.byteLength, 28);
    centralHeader.writeUInt32LE(localOffset, 42);

    localParts.push(localHeader, filename, compressed);
    centralParts.push(centralHeader, filename);
    localOffset += localHeader.byteLength + filename.byteLength + compressed.byteLength;
  }

  const centralOffset = localOffset;
  const centralSize = centralParts.reduce((sum, part) => sum + part.byteLength, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(centralOffset, 16);
  return Uint8Array.from(Buffer.concat([...localParts, ...centralParts, end]));
}

function zipDocxParts(documentXml: string, footnotesXml?: string): Uint8Array {
  return zipDocxEntries([
    { name: "word/document.xml", content: documentXml },
    ...(footnotesXml === undefined ? [] : [{ name: "word/footnotes.xml", content: footnotesXml }]),
  ]);
}

function headingParagraphXml(text: string, level = 1): string {
  return `<w:p><w:pPr><w:pStyle w:val="Heading${String(level)}"/></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
}

describe("docxParser", () => {
  it("extracts heading-based sections from DOCX", async () => {
    const result = await docxParser.parseAsync(
      selectionFromBytes(DOCX_SIMPLE, {
        extension: "docx",
        mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      }),
      buildParserOptions(),
    );
    expect(result.parser.parserId).toBe("docx");
    expect(result.parser.dependencyVersions).toEqual([{ packageName: "yauzl", version: "3.4.0" }]);
    expect(result.sections).toHaveLength(2);
    expect(result.units[0]).toMatchObject({
      kind: "section",
      sectionPath: ["Policy"],
    });
    expect(result.units[1]).toMatchObject({
      kind: "section",
      sectionPath: ["Policy", "Controls"],
    });
    expect("normalizedText" in result ? result.normalizedText : undefined).toContain("Policy");
    expect(result.diagnostics).toEqual([]);
  });

  it("emits a root section for paragraphs before the first heading", async () => {
    const result = await docxParser.parseAsync(
      selectionFromBytes(DOCX_WITH_PREAMBLE, {
        extension: "docx",
        mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      }),
      buildParserOptions(),
    );
    expect(result.units[0]).toMatchObject({
      kind: "section",
      sectionPath: [],
      characterStart: 0,
    });
    expect(result.units[1]).toMatchObject({
      kind: "section",
      sectionPath: ["Policy"],
    });
    expect("normalizedText" in result ? result.normalizedText : undefined).toContain(
      "Intro paragraph",
    );
  });

  // #2906 KEIKO-0759 — OOXML allows `<w:br w:type="page"/>` and `<w:br w:type="column"/>`,
  // and some generators attribute an ordinary manual break with `w:type="textWrapping"`.
  // The break-tag regexes previously required a bare self-closing tag (`<w:tab\s*/>` etc.),
  // so an attributed form went unmatched — a break inside `<w:t>...<w:br .../>...</w:t>`
  // survived to the text-run pipeline verbatim and appeared inside the resulting text as
  // literal XML. Broadened to `/<w:br\b[^>]*\/>/gi` so the attributed forms convert to
  // whitespace exactly like the bare form.
  it('substitutes an attributed <w:br w:type="page"/> inside a run with a newline', async () => {
    const xml = [
      "<w:document><w:body>",
      '<w:p><w:r><w:t>A<w:br w:type="page"/>B</w:t></w:r></w:p>',
      "</w:body></w:document>",
    ].join("");
    const result = await docxParser.parseAsync(
      selectionFromBytes(zipDocxParts(xml), { extension: "docx" }),
      buildParserOptions({ now: () => 0 }),
    );
    const normalizedText =
      "normalizedText" in result && typeof result.normalizedText === "string"
        ? result.normalizedText
        : "";
    expect(normalizedText).toMatch(/A\s+B/);
    // The literal XML fragment must not survive to the extracted text — that would be the
    // symptom of the un-widened regex leaving the tag unmatched.
    expect(normalizedText).not.toContain('<w:br w:type="page"/>');
  });

  // Same shape for `<w:tab w:val="…"/>` so both patterns tolerate attributes.
  it('substitutes an attributed <w:tab w:val="clear"/> inside a run with a tab', async () => {
    const xml = [
      "<w:document><w:body>",
      '<w:p><w:r><w:t>X<w:tab w:val="clear"/>Y</w:t></w:r></w:p>',
      "</w:body></w:document>",
    ].join("");
    const result = await docxParser.parseAsync(
      selectionFromBytes(zipDocxParts(xml), { extension: "docx" }),
      buildParserOptions({ now: () => 0 }),
    );
    const normalizedText =
      "normalizedText" in result && typeof result.normalizedText === "string"
        ? result.normalizedText
        : "";
    expect(normalizedText).toMatch(/X\s+Y/);
    expect(normalizedText).not.toContain('<w:tab w:val="clear"/>');
  });

  it("reports malformed archives safely", async () => {
    const result = await docxParser.parseAsync(
      selectionFromBytes(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), {
        extension: "docx",
        mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      }),
      buildParserOptions(),
    );
    expect(result.diagnostics[0]?.code).toBe("MALFORMED_INPUT");
  });

  it("refuses a password-protected DOCX with the closed encrypted code and no text", async () => {
    const result = await docxParser.parseAsync(
      selectionFromBytes(oleEncryptedPackage(), { extension: "docx" }),
      buildParserOptions(),
    );
    expect(result.diagnostics.map((entry) => [entry.code, entry.severity])).toEqual([
      ["ENCRYPTED_DOCUMENT", "error"],
    ]);
    expect(result.diagnostics[0]?.message).toBe(
      "docx is protected or in an old Office format; save an unprotected current copy and reindex",
    );
    expect(result.units).toEqual([]);
  });

  it("projects DOCX table rows with header/cell semantics and marks list items", async () => {
    const xml = [
      "<w:document><w:body>",
      headingParagraphXml("Policy"),
      '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/></w:numPr></w:pPr><w:r><w:t>Review backups</w:t></w:r></w:p>',
      "<w:tbl>",
      "<w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc><w:p><w:r><w:t>Name</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Status</w:t></w:r></w:p></w:tc></w:tr>",
      "<w:tr><w:tc><w:p><w:r><w:t>Firewall</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Enabled</w:t></w:r></w:p></w:tc></w:tr>",
      "</w:tbl>",
      "</w:body></w:document>",
    ].join("");
    const result = await docxParser.parseAsync(
      selectionFromBytes(zipDocxParts(xml), { extension: "docx" }),
      buildParserOptions({ now: () => 0 }),
    );
    const normalizedText =
      "normalizedText" in result && typeof result.normalizedText === "string"
        ? result.normalizedText
        : "";
    expect(normalizedText).toContain("- Review backups");
    expect(normalizedText).toContain("Table row 1: Name=Firewall | Status=Enabled");
  });

  it("preserves the first row when a text-only table has no DOCX header marker", async () => {
    const xml = [
      "<w:document><w:body><w:tbl>",
      "<w:tr><w:tc><w:p><w:r><w:t>Alice</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Open</w:t></w:r></w:p></w:tc></w:tr>",
      "<w:tr><w:tc><w:p><w:r><w:t>Bob</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Closed</w:t></w:r></w:p></w:tc></w:tr>",
      "</w:tbl></w:body></w:document>",
    ].join("");
    const result = await docxParser.parseAsync(
      selectionFromBytes(zipDocxParts(xml), { extension: "docx" }),
      buildParserOptions({ now: () => 0 }),
    );
    const normalizedText =
      "normalizedText" in result && typeof result.normalizedText === "string"
        ? result.normalizedText
        : "";

    expect(normalizedText).toContain("Table row 1: Column 1=Alice | Column 2=Open");
    expect(normalizedText).toContain("Table row 2: Column 1=Bob | Column 2=Closed");
  });

  it("preserves outer rows around a nested table and projects the nested rows separately", async () => {
    const xml = [
      "<w:document><w:body><w:tbl>",
      "<w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc><w:p><w:r><w:t>Name</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Status</w:t></w:r></w:p></w:tc></w:tr>",
      "<w:tr><w:tc><w:p><w:r><w:t>Before</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Present</w:t></w:r></w:p></w:tc></w:tr>",
      "<w:tr><w:tc><w:p><w:r><w:t>Container</w:t></w:r></w:p><w:tbl>",
      "<w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc><w:p><w:r><w:t>InnerKey</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>InnerValue</w:t></w:r></w:p></w:tc></w:tr>",
      "<w:tr><w:tc><w:p><w:r><w:t>Nested</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Only</w:t></w:r></w:p></w:tc></w:tr>",
      "</w:tbl></w:tc><w:tc><w:p><w:r><w:t>Has child</w:t></w:r></w:p></w:tc></w:tr>",
      "<w:tr><w:tc><w:p><w:r><w:t>After</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Done</w:t></w:r></w:p></w:tc></w:tr>",
      "</w:tbl></w:body></w:document>",
    ].join("");
    const result = await docxParser.parseAsync(
      selectionFromBytes(zipDocxParts(xml), { extension: "docx" }),
      buildParserOptions({ now: () => 0 }),
    );
    const normalizedText =
      "normalizedText" in result && typeof result.normalizedText === "string"
        ? result.normalizedText
        : "";

    expect(normalizedText).toContain("Table row 1: Name=Before | Status=Present");
    expect(normalizedText).toContain("Table row 3: Name=After | Status=Done");
    expect(normalizedText).toContain("Table row 2: Name=Container");
    expect(normalizedText).toContain("Table row 2: Status=Has child");
    expect(normalizedText).toContain("Table row 1: InnerKey=Nested | InnerValue=Only");
    expect(normalizedText.indexOf("Name=Container")).toBeLessThan(
      normalizedText.indexOf("InnerKey=Nested"),
    );
    expect(normalizedText.indexOf("InnerKey=Nested")).toBeLessThan(
      normalizedText.indexOf("Status=Has child"),
    );
    expect(normalizedText.indexOf("Status=Has child")).toBeLessThan(
      normalizedText.indexOf("Name=After"),
    );
    expect(normalizedText.match(/InnerKey=Nested \| InnerValue=Only/gu)).toHaveLength(1);
  });

  it("emits each table exactly once across multiple nesting levels", async () => {
    const xml = [
      "<w:document><w:body><w:tbl>",
      "<w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc><w:p><w:r><w:t>OuterKey</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>OuterValue</w:t></w:r></w:p></w:tc></w:tr>",
      "<w:tr><w:tc><w:p><w:r><w:t>Outer</w:t></w:r></w:p><w:tbl>",
      "<w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc><w:p><w:r><w:t>MiddleKey</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>MiddleValue</w:t></w:r></w:p></w:tc></w:tr>",
      "<w:tr><w:tc><w:p><w:r><w:t>Middle</w:t></w:r></w:p><w:tbl>",
      "<w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc><w:p><w:r><w:t>DeepKey</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>DeepValue</w:t></w:r></w:p></w:tc></w:tr>",
      "<w:tr><w:tc><w:p><w:r><w:t>Deep</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Once</w:t></w:r></w:p></w:tc></w:tr>",
      "</w:tbl></w:tc><w:tc><w:p><w:r><w:t>Layer</w:t></w:r></w:p></w:tc></w:tr>",
      "</w:tbl></w:tc><w:tc><w:p><w:r><w:t>Container</w:t></w:r></w:p></w:tc></w:tr>",
      "</w:tbl></w:body></w:document>",
    ].join("");
    const result = await docxParser.parseAsync(
      selectionFromBytes(zipDocxParts(xml), { extension: "docx" }),
      buildParserOptions({ now: () => 0 }),
    );
    const normalizedText =
      "normalizedText" in result && typeof result.normalizedText === "string"
        ? result.normalizedText
        : "";

    expect(normalizedText.match(/DeepKey=Deep \| DeepValue=Once/gu)).toHaveLength(1);
  });

  it("fails closed when a nested table is unterminated", async () => {
    const xml =
      "<w:document><w:body><w:tbl><w:tr><w:tc>" +
      "<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Nested</w:t></w:r></w:p></w:tc></w:tr>" +
      "</w:tc></w:tr></w:body></w:document>";
    const result = await docxParser.parseAsync(
      selectionFromBytes(zipDocxParts(xml), { extension: "docx" }),
      buildParserOptions({ now: () => 0 }),
    );

    expect(result.diagnostics[0]?.code).toBe("MALFORMED_INPUT");
  });

  it("extracts DOCX footnotes into the normalized text", async () => {
    const documentXml =
      "<w:document><w:body><w:p><w:r><w:t>Body text</w:t></w:r></w:p></w:body></w:document>";
    const footnotesXml =
      '<w:footnotes><w:footnote w:id="2"><w:p><w:r><w:t>Footnote body</w:t></w:r></w:p></w:footnote></w:footnotes>';
    const result = await docxParser.parseAsync(
      selectionFromBytes(zipDocxParts(documentXml, footnotesXml), { extension: "docx" }),
      buildParserOptions({ now: () => 0 }),
    );
    expect("normalizedText" in result ? result.normalizedText : "").toContain(
      "Footnote 2: Footnote body",
    );
  });

  it("rejects inflated document.xml entries that exceed parser limits", async () => {
    const bomb = zipDocumentXml(`<w:document>${"A".repeat(65_536)}</w:document>`);
    const result = await docxParser.parseAsync(
      selectionFromBytes(bomb, {
        extension: "docx",
        mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      }),
      buildParserOptions({ maxBytes: 4096 }),
    );
    // #4235: a part that inflates beyond its size ceiling is a size refusal with its own code and
    // message, not a malformed package; a compression-ratio breach stays MALFORMED_INPUT (see the
    // structure tests).
    expect(result.diagnostics[0]?.code).toBe("OVERSIZED_FILE");
    expect(result.diagnostics[0]?.message).toBe(
      "docx part exceeds the inflated size limit of the parser",
    );
  });

  it("aborts a many-entry docx zip walk with PARSER_TIMEOUT instead of walking every entry (KEIKO-0428)", async () => {
    // KEIKO-0428: readDocxXmlPartsFromZip used to drive yauzl's central-directory 'entry' loop
    // to completion with no per-entry deadline or entry-count bound; only `input.bytes.byteLength
    // > maxBytes` guarded the outer scan, and a ZIP whose central directory is huge easily fits
    // that budget (~46 bytes per entry + filename). Feed the parser a ZIP with many non-matching
    // entries followed by a valid document.xml, cap maxEntries indirectly by exceeding the fixed
    // MAX_DOCX_ZIP_ENTRIES ceiling, and assert the parse aborts with the shared PARSER_TIMEOUT
    // diagnostic code instead of a MALFORMED_INPUT or a hung run.
    const filler = Array.from({ length: 5_000 }, (_, index) => ({
      name: `assets/filler-${String(index).padStart(6, "0")}.xml`,
      content: "<x/>",
    }));
    const document = {
      name: "word/document.xml",
      content: "<w:document><w:body><w:p><w:r><w:t>Body</w:t></w:r></w:p></w:body></w:document>",
    };
    const bytes = zipDocxEntries([...filler, document]);
    const result = await docxParser.parseAsync(
      selectionFromBytes(bytes, {
        extension: "docx",
        mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      }),
      buildParserOptions({ now: () => 0 }),
    );
    expect(result.diagnostics.some((entry) => entry.code === "PARSER_TIMEOUT")).toBe(true);
    expect(result.units.filter((unit) => unit.kind === "section")).toEqual([]);
  });

  it("stops section emission at maxUnitsPerDocument", async () => {
    const xml = `<w:document>${Array.from({ length: 5 }, (_, index) =>
      headingParagraphXml(`Section ${String(index + 1)}`),
    ).join("")}</w:document>`;
    const result = await docxParser.parseAsync(
      selectionFromBytes(zipDocumentXml(xml), {
        extension: "docx",
        mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      }),
      buildParserOptions({ maxUnitsPerDocument: 2, now: () => 0 }),
    );
    expect(result.units).toHaveLength(2);
    expect(result.diagnostics.some((diagnostic) => diagnostic.code === "UNIT_LIMIT_REACHED")).toBe(
      true,
    );
  });
});
