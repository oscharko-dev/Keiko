/**
 * Window header layout regression — the header row holds the icon, the title, the path pill and
 * the window buttons. The path pill started at its full width while the title shrank, so a Files
 * window at its 290px default read "F…". The pill must give way first, down to its 72px floor; only a
 * header too narrow for that floor lets it yield, and a header too narrow for the pill drops it. The
 * content zoom group keeps its full width (a shrunk group painted its buttons over the title and the
 * window buttons on hover) and drops out of a narrow header — later with no path pill, so the
 * default history windows keep it. The rendered widths are measured by
 * tests/e2e/window-header-fit.smoke.spec.ts.
 */
import postcss, { type AtRule, type Declaration, type Rule } from "postcss";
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

function containerDeclarations(selector: string): Map<string, string> {
  const found = new Map<string, string>();
  root.walkAtRules("container", (atRule: AtRule) => {
    atRule.walkRules((rule: Rule) => {
      if (!rule.selectors.some((s) => s.trim() === selector)) return;
      rule.walkDecls((decl: Declaration) => {
        found.set(`${atRule.params} ${decl.prop}`, decl.value);
      });
    });
  });
  return found;
}

describe("window header styles", () => {
  it("lets the path pill give way before the title", () => {
    const pill = declarationsFor(".win-sub");
    expect(pill.get("flex")).toBe("0 100000 auto");
    expect(pill.get("min-width")).toBe("72px");
    expect(declarationsFor(".win-title").get("min-width")).toBe("0");
  });

  it("lets the floor yield in a narrow header and drops the pill in a tiny one", () => {
    expect(declarationsFor(".win-head").get("container-type")).toBe("inline-size");
    const narrow = containerDeclarations(".win-head .win-sub");
    expect(narrow.get("(max-width: 203px) min-width")).toBe("max(0px, calc((100% - 132px) / 2))");
    expect(narrow.get("(max-width: 170px) display")).toBe("none");
  });

  it("keeps the zoom group whole and drops it from a header too narrow for it", () => {
    expect(declarationsFor(".win-zoom").get("flex")).toBe("none");
    expect(declarationsFor(".win-zoom").has("min-width")).toBe(false);
    expect(containerDeclarations(".win-head .win-zoom").get("(max-width: 359px) display")).toBe(
      "none",
    );
    expect(
      containerDeclarations(".win-head:has(.win-sub) .win-zoom").get("(max-width: 439px) display"),
    ).toBe("none");
  });
});
