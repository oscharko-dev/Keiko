import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "postcss";
import { describe, expect, it } from "vitest";

/** What a class of the header's banner gets from the narrow slot's rules, or outside of them. */
function declarations(className: string, narrow: boolean): Record<string, string> {
  const css = parse(readFileSync(join(import.meta.dirname, "Banner.module.css"), "utf8"));
  const styles: Record<string, string> = {};
  css.walkRules((rule) => {
    const parent = rule.parent;
    const inNarrowSlot =
      parent?.type === "atrule" &&
      "name" in parent &&
      parent.name === "container" &&
      parent.params === "(max-width: 340px)";
    if (inNarrowSlot !== narrow || !rule.selector.endsWith(className)) return;
    rule.walkDecls((declaration) => {
      styles[declaration.prop] = declaration.value;
    });
  });
  return styles;
}

// jsdom evaluates no container query, so the rules themselves are read (messages.html#banners).
describe("the header's banner in a narrow slot", () => {
  it("shows the short line where it hides the line", () => {
    expect(declarations(".cmpText", true)["clip-path"]).toBe("inset(50%)");

    const short = declarations(".cmpShortLine", true);
    expect(short.display).toBe("block");
    expect(short).not.toHaveProperty("clip-path");
    expect(short).toMatchObject({ overflow: "hidden", "text-overflow": "ellipsis" });
  });

  it("shows only the line where it has room", () => {
    expect(declarations(".cmpShortLine", false)).toEqual({ display: "none" });
    expect(declarations(".cmpText", false)).not.toHaveProperty("clip-path");
  });
});
