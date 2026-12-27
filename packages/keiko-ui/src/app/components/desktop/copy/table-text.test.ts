import { expect, it } from "vitest";
import { checkProperty } from "../../../../../../../tests/support/property-testing";
import { spreadsheetCell } from "./table-text";

it.each(["-.5", "-1e5", "-5 €", "-$5", "+3,5 %", "- 5", "-1 234,50 EUR", "-", "5", "a-b"])(
  "leaves %s a number or a word",
  (cell) => {
    expect(spreadsheetCell(cell)).toBe(cell);
  },
);

it.each([
  "=1+1",
  "-1+1",
  "+A1",
  "@SUM(A1)",
  "-2(3)",
  "-5+cmd|' /C calc'!A0",
  '"=1+1"',
  "-e5",
  "+5 min",
  "+1 new",
])("marks %s as text", (cell) => {
  expect(spreadsheetCell(cell)).toBe(`'${cell}`);
});

it("never hands a spreadsheet a cell that names a function, a cell or a program", async () => {
  const pieces = [
    "=",
    "+",
    "-",
    "@",
    '"',
    " ",
    "\t",
    "1",
    "2.5",
    "A1",
    "SUM(",
    ")",
    "|",
    "!",
    "%",
    "€",
    "min",
    "EUR",
  ];
  await checkProperty({
    name: "a copied cell that starts like a formula holds nothing but one amount",
    generate: (random) =>
      random.pick(["", "+1", "-2.5"]) +
      Array.from({ length: random.integer(1, 7) }, () => random.pick(pieces)).join(""),
    property: (text) => {
      const cell = spreadsheetCell(text);
      if (/^["\s]*[=@+-]/u.test(cell)) expect(cell).toMatch(/^[+-][\d.,\s%€]*(?:EUR)?$/u);
    },
  });
});
