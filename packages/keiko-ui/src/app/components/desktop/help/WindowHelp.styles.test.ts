import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "postcss";
import { describe, expect, it } from "vitest";

function rulesHidingPorts(): readonly Record<string, string>[] {
  const css = parse(readFileSync(join(import.meta.dirname, "WindowHelp.module.css"), "utf8"));
  const found: Record<string, string>[] = [];
  css.walkRules((rule) => {
    if (!rule.selector.endsWith(" .cmpPort")) return;
    const declarations: Record<string, string> = { selector: rule.selector };
    rule.walkDecls((declaration) => {
      declarations[declaration.prop] = declaration.value;
    });
    found.push(declarations);
  });
  return found;
}

describe("window help button styles", () => {
  it("hides the connection ports while the help button or its tooltip is hovered", () => {
    const rules = rulesHidingPorts();
    expect(rules).toHaveLength(1);
    const [rule] = rules;
    expect(rule?.["selector"]).toContain(".cmpButton:hover");
    expect(rule?.["selector"]).toContain(".cmpTooltip:hover");
    // A connect flow in progress keeps its ports.
    expect(rule?.["selector"]).toContain(":not([data-conn])");
    expect(rule?.["opacity"]).toBe("0");
    expect(rule?.["pointer-events"]).toBe("none");
  });
});
