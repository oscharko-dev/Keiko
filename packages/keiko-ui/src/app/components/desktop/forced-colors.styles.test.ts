import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "postcss";
import { expect, it } from "vitest";

function forcedStyles(file: string, selector: string): Record<string, string> {
  const styles: Record<string, string> = {};
  const sheet = parse(readFileSync(join(import.meta.dirname, file), "utf8"));
  sheet.walkAtRules("media", (media) => {
    if (media.params !== "(forced-colors: active)") return;
    media.walkRules((rule) => {
      if (!rule.selectors.includes(selector)) return;
      rule.walkDecls((decl) => {
        styles[decl.prop] = decl.value;
      });
    });
  });
  return styles;
}

it("pairs the workspace icon with its system background in forced colors", () => {
  expect(forcedStyles("TaskWorkspaceSwitcher.module.css", ".cmp-ci")).toMatchObject({
    background: "Highlight",
    color: "HighlightText",
  });
});

it("marks the hovered history title even when accent colors are overridden", () => {
  const file = "widgets/coding-workbench/CodingHistory.module.css";
  expect(forcedStyles(file, ".cmpOpen:hover strong")).toMatchObject({
    color: "ButtonText",
    "text-decoration": "underline",
  });
});
