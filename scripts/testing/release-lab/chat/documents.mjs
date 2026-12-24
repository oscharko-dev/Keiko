import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import { buildTextPdf } from "../../../../packages/keiko-local-knowledge/dist/parsers/parser-test-fixtures.js";
import {
  buildDocx,
  documentXml,
  textPara,
} from "../../../../packages/keiko-local-knowledge/dist/parsers/docx-test-fixtures.js";
import {
  buildWorkbook,
  inlineCell,
  rowXml,
  sheetXml,
} from "../../../../packages/keiko-local-knowledge/dist/parsers/xlsx-workbook-fixtures.js";
import {
  buildPptx,
  slidePartXml,
  shapeXml,
  paragraphXml,
  runXml,
} from "../../../../packages/keiko-local-knowledge/dist/parsers/pptx-test-fixtures.js";

const office = "application/vnd.openxmlformats-officedocument.";
const formats = {
  pdf: ["application/pdf", (text) => buildTextPdf([text])],
  docx: [
    office + "wordprocessingml.document",
    (text) => buildDocx({ document: documentXml(textPara(text)) }),
  ],
  xlsx: [
    office + "spreadsheetml.sheet",
    (text) =>
      buildWorkbook({
        sheets: [{ name: "Inventory", xml: sheetXml(rowXml(1, inlineCell("A1", text))) }],
      }),
  ],
  pptx: [
    office + "presentationml.presentation",
    (text) =>
      buildPptx([
        {
          file: "slide1.xml",
          relationshipId: "rId1",
          xml: slidePartXml(shapeXml("body", paragraphXml(runXml(text)))),
        },
      ]),
  ],
  html: ["text/html", (text) => "<html><body><p>" + text + "</p></body></html>"],
  csv: ["text/csv", (text) => "Inventory\r\n" + text + "\r\n"],
  unknown: ["application/octet-stream", (text) => text],
};

export function originals() {
  return Object.entries(formats).map(([extension, [mimeType, encode]]) => {
    const witness = randomBytes(6).toString("hex").toUpperCase();
    const buffer = Buffer.from(encode("Shipment reference " + witness));
    return { witness, file: { name: "inventory." + extension, mimeType, buffer } };
  });
}
