// Minimal but well-formed PDF files for tests of the connected-document paths (#4757): one text
// line per entry, an exact cross-reference table, no third-party writer. Page content is compressed
// as real PDF writers do, so a long text is larger than the file that holds it.

import { deflateSync } from "node:zlib";

function escapedPdfText(line: string): string {
  return line.replace(/[\\()]/gu, (character) => `\\${character}`);
}

/** The compressed page content, one character per byte. */
function pageContent(lines: readonly string[]): string {
  const rows = lines.map((line) => `(${escapedPdfText(line)}) Tj T*`).join("\n");
  return deflateSync(`BT /F1 10 Tf 12 TL 50 780 Td\n${rows}\nET`).toString("latin1");
}

/** A PDF with one page per entry of `pages`. ASCII text only: the font has no custom encoding. */
export function textPdf(pages: readonly (readonly string[])[]): Uint8Array {
  const pageIds = pages.map((_, index) => 4 + index * 2);
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${String(id)} 0 R`).join(" ")}] /Count ${String(pages.length)} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ...pages.flatMap((lines, index) => {
      const content = pageContent(lines);
      return [
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ${String(5 + index * 2)} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`,
        `<< /Length ${String(content.length)} /Filter /FlateDecode >>\nstream\n${content}\nendstream`,
      ];
    }),
  ];
  let body = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = body.length;
    body += `${String(index + 1)} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const table = offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  const size = String(objects.length + 1);
  return Buffer.from(
    `${body}xref\n0 ${size}\n0000000000 65535 f \n${table}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${String(body.length)}\n%%EOF\n`,
    "latin1",
  );
}

/** A scanned page as the extractor sees it: a valid page without any text. */
export function scannedPdf(): Uint8Array {
  return textPdf([[]]);
}
