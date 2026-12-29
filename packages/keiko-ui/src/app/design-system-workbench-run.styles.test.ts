import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "postcss";
import { expect, it } from "vitest";

// The dock's .ph represents the typing line even when a permission has a delivery note.
it("keeps the input line in the narrow Workbench while a decision waits", () => {
  const path = resolve(__dirname, "../../../../design-system/workbench-run.css");
  const css = readFileSync(path, "utf8");
  const hidden: string[] = [];
  const inputs: string[] = [];
  parse(css).walkAtRules("container", (container) => {
    container.walkRules((rule) => {
      if (!rule.selector.includes(".wr-held") || !rule.selector.includes(".ph")) return;
      if (rule.selector === ".wr-held + .wf-box > .ph") inputs.push(rule.selector);
      rule.walkDecls("display", (declaration) => {
        if (declaration.value === "none") hidden.push(rule.selector);
      });
    });
  });
  expect(inputs).toHaveLength(1);
  expect(hidden).toEqual([]);
});
