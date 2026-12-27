import type { SafeMarkdownNode } from "@/lib/safe-markdown";

type ShownText = (text: string) => string;

function cellText(node: SafeMarkdownNode, shown: ShownText): string {
  if (node.kind === "text") return shown(node.text ?? "");
  return node.text ?? (node.children ?? []).map((child) => cellText(child, shown)).join("");
}

// A spreadsheet runs a pasted cell that starts like a formula. The text of an answer is not the
// person's own, so such a cell is marked as text; only a whole signed number, with its currency,
// percent sign or power, stays a number.
// Quotes around a cell are taken off by the paste, so what stands in them counts too.
const STARTS_A_FORMULA = /^["\s]*[=@+-]/u;
const ONLY_A_SIGN = /^[+-]\s?$/u;
const SIGN_AND_CURRENCY = /^[+-]\s?(?:\p{Sc}\s?)?/u;
const UNIT = /\s?(?:%|\p{Sc}|[A-Z]{3})$/u;
const NUMBER = /^(?:\d[\d.,\s]*|[.,]\d+)(?:[eE][+-]?\d+)?$/u;

function isSignedNumber(line: string): boolean {
  if (ONLY_A_SIGN.test(line)) return true;
  return NUMBER.test(line.replace(SIGN_AND_CURRENCY, "").replace(UNIT, ""));
}

/** A cell a spreadsheet takes as what it says and never runs. */
export function spreadsheetCell(text: string): string {
  const line = text.replace(/\s+/gu, " ").trim();
  return STARTS_A_FORMULA.test(line) && !isSignedNumber(line) ? `'${line}` : line;
}

function rows(node: SafeMarkdownNode): readonly SafeMarkdownNode[] {
  return node.kind === "tr" ? [node] : (node.children ?? []).flatMap(rows);
}

/**
 * A table as a spreadsheet takes it from the clipboard: tabs between cells, a line for each row.
 * `shown` turns an answer's text into what the page shows of it.
 */
export function tableText(table: SafeMarkdownNode, shown: ShownText = (text) => text): string {
  return rows(table)
    .map((row) =>
      (row.children ?? []).map((cell) => spreadsheetCell(cellText(cell, shown))).join("\t"),
    )
    .join("\n");
}
