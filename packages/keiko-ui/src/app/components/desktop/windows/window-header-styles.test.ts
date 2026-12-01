/**
 * Window header layout regression — the header row holds the icon, the title, the path pill and
 * the window buttons. The path pill started at its full width while the title shrank, so a Files
 * window at its 290px default read "F…". The pill must give way first, down to a floor that itself
 * yields to the room the window buttons leave, and a header too narrow for the pill drops it. The
 * rendered widths are measured by tests/e2e/window-header-fit.smoke.spec.ts.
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

function containerRuleHides(selector: string): boolean {
  let hides = false;
  root.walkAtRules("container", (atRule: AtRule) => {
    atRule.walkRules((rule: Rule) => {
      if (!rule.selectors.some((s) => s.trim() === selector)) return;
      rule.walkDecls("display", (decl: Declaration) => {
        if (decl.value === "none") hides = true;
      });
    });
  });
  return hides;
}

describe("window header styles", () => {
  it("lets the path pill give way before the title", () => {
    const pill = declarationsFor(".win-sub");
    expect(pill.get("flex")).toBe("0 100000 auto");
    expect(pill.get("min-width")).toBe("min(72px, max(0px, calc((100% - 132px) / 2)))");
    expect(declarationsFor(".win-title").get("min-width")).toBe("0");
  });

  it("drops the pill in a header too narrow for it", () => {
    expect(declarationsFor(".win-head").get("container-type")).toBe("inline-size");
    expect(containerRuleHides(".win-head .win-sub")).toBe(true);
  });
});
