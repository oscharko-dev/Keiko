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

it("pairs the active workspace label with its system background in forced colors", () => {
  const file = "TaskWorkspaceManager.module.css";
  expect(forcedStyles(file, ".cmp-meta")).toMatchObject({
    background: "Canvas",
    color: "CanvasText",
  });
  expect(forcedStyles(file, ".cmp-active")).toMatchObject({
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
