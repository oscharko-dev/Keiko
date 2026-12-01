/**
 * Window header layout regression — the header row holds the icon, the title, the path pill and
 * the window buttons. The path pill kept its room while the title shrank, so a Files window at its
 * 290px default read "F…". The title must keep its width (a long title is capped and ends in an
 * ellipsis) and the path pill must be the part that gives way, down to its floor.
 */
import postcss, { type Declaration, type Rule } from "postcss";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readStylesheet } from "../../../../../read-stylesheet.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = postcss.parse(readStylesheet(resolve(here, "../../../globals.css")));

function declarationsFor(selector: string): Map<string, string> {
  const found = new Map<string, string>();
  root.walkRules((rule: Rule) => {
    if (rule.parent?.type !== "root") return;
    if (!rule.selectors.some((s) => s.trim() === selector)) return;
    rule.walkDecls((decl: Declaration) => {
      found.set(decl.prop, decl.value);
    });
  });
  return found;
}

describe("window header styles", () => {
  it("keeps the window title from shrinking and caps a long title", () => {
    const title = declarationsFor(".win-title");
    expect(title.get("flex")).toBe("none");
    expect(title.get("max-width")).toBe("45%");
    expect(title.get("text-overflow")).toBe("ellipsis");
  });

  it("lets the path pill give way down to its floor", () => {
    const pill = declarationsFor(".win-sub");
    expect(pill.get("flex")).toBe("0 1 auto");
    expect(pill.get("min-width")).toBe("72px");
  });
});
