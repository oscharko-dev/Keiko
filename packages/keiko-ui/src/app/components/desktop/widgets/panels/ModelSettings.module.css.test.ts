// Narrow Settings windows (FU-1218-07.16, FU-1218-86.1): read from the shipped stylesheet.
import postcss, { type AtRule, type Declaration } from "postcss";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const sheet = postcss.parse(readFileSync(resolve(here, "ModelSettings.module.css"), "utf8"));

function narrowDeclaration(selector: string, property: string): string | undefined {
  let value: string | undefined;
  sheet.walkAtRules("container", (container: AtRule) => {
    container.walkRules((rule) => {
      if (!rule.selectors.includes(selector)) return;
      rule.walkDecls(property, (decl: Declaration) => {
        value = decl.value;
      });
    });
  });
  return value;
}

describe("model settings in a narrow window", () => {
  it("takes the check details out of their left indent", () => {
    expect(narrowDeclaration(".cmpModelDetails", "margin-inline-start")).toBe("var(--space-4)");
  });

  it("wraps a long role value instead of cutting it off", () => {
    expect(narrowDeclaration(".cmpRoleValue", "white-space")).toBe("normal");
    expect(narrowDeclaration(".cmpRoleValue", "overflow-wrap")).toBe("anywhere");
  });
});

it("keeps check details as distinct as the model rows, with secondary text", () => {
  const edges = new Map<string, string>();
  let detailText: string | undefined;
  sheet.walkRules((rule) => {
    if (rule.selectors.includes(".cmpModelDetails")) {
      rule.walkDecls("color", (decl) => {
        detailText = decl.value;
      });
    }
    for (const selector of rule.selectors) {
      rule.walkDecls(/^border(?:-top)?$/u, (decl) => {
        edges.set(selector, decl.value);
      });
    }
  });
  expect(detailText).toBe("var(--text-secondary)");
  const separator = edges.get(".cmpModelItem + .cmpModelItem");
  expect(separator).toContain("var(--border-strong)");
  expect(edges.get(".cmpModelList")).toBe(separator);
  expect(edges.get(".cmpModelDetails")).toBe(separator);
  expect(edges.get(".cmpRoleSelect")).toBe(separator);
});
