// A spreadsheet program in a language with a decimal comma (German Excel) splits a CSV at semicolons
// and reads "1.5" as a date. This rewrites the report's CSV export for it: semicolons between cells
// and a decimal comma in the number columns. Text cells stay byte for byte, quoted where they must be.

const BYTE_ORDER_MARK = "\uFEFF";
/** The columns that hold numbers; a version number in a summary is never one. */
const NUMBER_COLUMNS: ReadonlySet<string> = new Set([
  "estimate",
  "estimateHours",
  "estimatePersonDays",
  "remainingHours",
  "spentHours",
]);
const DECIMAL = /^-?\d+\.\d+$/u;
const CELL = /("(?:[^"]|"")*"|[^",\r\n]*)(,|\r\n|$)/uy;

/** The records of an RFC 4180 text, each cell as it was written, quotes included. */
function records(text: string): readonly (readonly string[])[] {
  const result: string[][] = [];
  let record: string[] = [];
  CELL.lastIndex = 0;
  while (CELL.lastIndex < text.length) {
    const match = CELL.exec(text);
    if (match === null) break;
    record.push(match[1] ?? "");
    if (match[2] === ",") continue;
    result.push(record);
    record = [];
  }
  return result;
}

function cellFor(raw: string, numeric: boolean): string {
  if (numeric && DECIMAL.test(raw)) return raw.replace(".", ",");
  return raw.includes(";") && !raw.startsWith('"') ? `"${raw}"` : raw;
}

export function jiraReportSpreadsheetCsv(csv: string): string {
  const marked = csv.startsWith(BYTE_ORDER_MARK);
  const [header = [], ...rows] = records(marked ? csv.slice(1) : csv);
  const numeric = header.map((name) => NUMBER_COLUMNS.has(name));
  const lines = [
    header.join(";"),
    ...rows.map((row) =>
      row.map((cell, index) => cellFor(cell, numeric[index] === true)).join(";"),
    ),
  ];
  return `${marked ? BYTE_ORDER_MARK : ""}${lines.join("\r\n")}\r\n`;
}
