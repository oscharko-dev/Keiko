// A Jira or GitHub row moves its state and actions below the name in a narrow window. The rule that
// does it sits in pod-row.module.css and asks the list for its width, so the list has to be a
// container; without it the name and address of such a row are squeezed to nothing.

import postcss, { type Root } from "postcss";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const parse = (path: string): Root => postcss.parse(readFileSync(resolve(here, path), "utf8"));

function containerType(root: Root, selector: string): string | undefined {
  let value: string | undefined;
  root.walkRules((rule) => {
    if (rule.selector !== selector) return;
    rule.walkDecls("container-type", (decl) => {
      value = decl.value;
    });
  });
  return value;
}

describe("embedded Pod lists", () => {
  it("are containers, as the Knowledge Pod list is", () => {
    const shared = parse("../../../../local-knowledge/pod-row.module.css");
    const embedded = parse("connectors.module.css");

    expect(containerType(embedded, ".scope.cmpEmbedded .cmpPodList")).toBe(
      containerType(shared, ".cmpPodList"),
    );
    expect(containerType(shared, ".cmpPodList")).toBe("inline-size");
  });
});
