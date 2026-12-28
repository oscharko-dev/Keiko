import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "postcss";
import { describe, expect, it } from "vitest";

type Declarations = Readonly<Record<string, string>>;

function declarations(file: string, selector: string): Declarations {
  const values: Record<string, string> = {};
  parse(readFileSync(join(import.meta.dirname, file), "utf8")).walkRules((rule) => {
    if (rule.parent?.type !== "atrule" && rule.selectors.includes(selector))
      rule.walkDecls((item) => {
        values[item.prop] = item.value;
      });
  });
  return values;
}

// jsdom applies no layout, so the rules are pinned where they are declared. A size container reports
// no width of its own to a parent as wide as its content: the card with the created issue's link
// then stood in a strip a few pixels wide under the person's message.
describe("the width of the tool results in a message as wide as its content", () => {
  const history = "widgets/coding-workbench/CodingHistory.module.css";

  it("states a readable width while the layout stays a size container", () => {
    const layout = declarations("JiraChatTools.module.css", ".cmpLayout");
    expect(layout["container-type"]).toBe("inline-size");
    expect(layout["contain-intrinsic-inline-size"]).toBe("40rem");
  });

  it("never lets that width push a Workbench message past a narrow window", () => {
    expect(declarations(history, '.cmpMessage[data-role="user"]')).toMatchObject({
      width: "fit-content",
      "max-width": "100%",
    });
    expect(declarations(history, ".cmpTranscript")).toMatchObject({
      display: "grid",
      "grid-template-columns": "minmax(0, 1fr)",
    });
  });
});
