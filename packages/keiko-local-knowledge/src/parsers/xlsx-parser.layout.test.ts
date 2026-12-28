import { describe, expect, it } from "vitest";

import {
  buildWorkbook,
  inlineCell,
  parseWorkbook,
  rowXml,
  sheetXml,
} from "./xlsx-workbook-fixtures.js";

describe("worksheet layout after sheetData", () => {
  it("keeps hidden column metadata after a comment that mentions sheetData", async () => {
    const xml = sheetXml(rowXml(1, inlineCell("A1", "Policy")), {
      before: '<!-- template <sheetData> --><cols><col min="1" max="1" hidden="1"/></cols>',
    });
    const parsed = await parseWorkbook(buildWorkbook({ sheets: [{ name: "Rules", xml }] }));
    expect(parsed.diagnostics).toContainEqual(
      expect.objectContaining({ code: "TABLE_HIDDEN_CONTENT" }),
    );
  });

  it("keeps merged cells before a trailing comment that contains a row close tag", async () => {
    const rows =
      rowXml(1, inlineCell("A1", "Group") + inlineCell("B1", "Item")) +
      rowXml(2, inlineCell("A2", "Policy") + inlineCell("B2", "Read")) +
      rowXml(3, inlineCell("B3", "Apply"));
    const xml = sheetXml(rows, {
      after: '<mergeCells count="1"><mergeCell ref="A2:A3"/></mergeCells><!-- end of </row> -->',
    });
    const parsed = await parseWorkbook(buildWorkbook({ sheets: [{ name: "Rules", xml }] }));
    expect(parsed.lines).toEqual([
      "Rules!2: Group=Policy | Item=Read",
      "Rules!3: Group=Policy | Item=Apply",
    ]);
  });
});
