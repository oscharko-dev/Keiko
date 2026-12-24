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
const PLAIN_END = /[",\r\n]/gu;
const SEPARATORS = [",", "\r\n"] as const;

// Where a quoted cell ends, or nothing when it is never closed. A doubled quote is part of the cell.
// Read by position: a pattern over a long cell overflows the stack.
function quotedEnd(text: string, start: number): number | undefined {
  let at = text.indexOf('"', start + 1);
  while (at !== -1 && text[at + 1] === '"') at = text.indexOf('"', at + 2);
  return at === -1 ? undefined : at + 1;
}

function plainEnd(text: string, start: number): number {
  PLAIN_END.lastIndex = start;
  return PLAIN_END.exec(text)?.index ?? text.length;
}

interface Cell {
  readonly raw: string;
  readonly separator: string;
}

/** The cell at `start` with what ends it, or nothing when the text is no CSV from here on. */
function cellAt(text: string, start: number): Cell | undefined {
  const end = text[start] === '"' ? quotedEnd(text, start) : plainEnd(text, start);
  if (end === undefined) return undefined;
  const separator = SEPARATORS.find((candidate) => text.startsWith(candidate, end));
  if (separator === undefined && end !== text.length) return undefined;
  return { raw: text.slice(start, end), separator: separator ?? "" };
}

/** The records of an RFC 4180 text, each cell as it was written, quotes included. */
function records(text: string): readonly (readonly string[])[] {
  const result: string[][] = [];
  let record: string[] = [];
  let at = 0;
  while (at < text.length) {
    const cell = cellAt(text, at);
    if (cell === undefined) break;
    at += cell.raw.length + cell.separator.length;
    record.push(cell.raw);
    if (cell.separator === ",") continue;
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
