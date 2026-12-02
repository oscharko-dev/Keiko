/**
 * Dialog chrome style regression — the shared `.dlg-*` header rules lived in the same
 * comma-joined selectors as the retired launcher palette. Removing the palette (1.5.13)
 * deleted them, so the New window and relationship dialogs rendered the title and
 * subtitle as one run-on line with an unstyled close button. Every `dlg-*` class a dialog
 * renders must keep a rule in globals.css, and the header must stay a row of icon, text
 * column and close button.
 */
import postcss, { type Declaration, type Rule } from "postcss";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readStylesheet } from "../../../../../read-stylesheet.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = postcss.parse(readStylesheet(resolve(here, "../../../globals.css")));

function declarationsFor(selector: string): Map<string, string> {
  const found = new Map<string, string>();
  root.walkRules((rule: Rule) => {
    if (!rule.selectors.some((s) => s.trim() === selector)) return;
    rule.walkDecls((decl: Declaration) => {
      found.set(decl.prop, decl.value);
    });
  });
  return found;
}

function dialogClassNames(): Set<string> {
  const names = new Set<string>();
  for (const file of readdirSync(here)) {
    if (!file.endsWith(".tsx") || file.endsWith(".test.tsx")) continue;
    const source = readFileSync(resolve(here, file), "utf8");
    for (const match of source.matchAll(/className="([^"]+)"/g)) {
      for (const token of (match[1] ?? "").split(/\s+/)) {
        if (token.startsWith("dlg-")) names.add(token);
      }
    }
  }
  return names;
}

describe("dialog chrome styles", () => {
  it("finds the dialog classes it guards", () => {
    const names = dialogClassNames();
    expect(names.has("dlg-head")).toBe(true);
    expect(names.has("dlg-x")).toBe(true);
  });

  it("keeps a globals.css rule for every dlg-* class a dialog renders", () => {
    const missing = [...dialogClassNames()].filter(
      (name) => declarationsFor(`.${name}`).size === 0,
    );
    expect(missing).toEqual([]);
  });

  it("lays the header out as one row with a column of title and subtitle", () => {
    expect(declarationsFor(".dlg-head").get("display")).toBe("flex");
    expect(declarationsFor(".dlg-head").get("align-items")).toBe("center");
    expect(declarationsFor(".dlg-htext").get("display")).toBe("flex");
    expect(declarationsFor(".dlg-htext").get("flex-direction")).toBe("column");
  });

  it("styles the close button as a fixed-size target with a visible focus ring", () => {
    const close = declarationsFor(".dlg-x");
    expect(close.get("width")).toBe("30px");
    expect(close.get("height")).toBe("30px");
    expect(declarationsFor(".dlg-x:focus-visible").get("outline")).toContain("--focus-ring");
  });
});
