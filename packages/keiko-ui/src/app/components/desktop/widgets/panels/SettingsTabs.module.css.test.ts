// One active marker on the Settings tabs (FU-1218-20.7): read from the shipped stylesheet.
import postcss, { type Declaration } from "postcss";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const sheet = postcss.parse(readFileSync(resolve(here, "SettingsTabs.module.css"), "utf8"));

function activeDeclaration(property: string): string | undefined {
  let value: string | undefined;
  sheet.walkRules((rule) => {
    if (!rule.selectors.includes('button.cmpSettingsTab[data-on="true"]')) return;
    rule.walkDecls(property, (decl: Declaration) => {
      value = decl.value;
    });
  });
  return value;
}

describe("the active Settings tab", () => {
  it("is marked by the underline and the word, not by a filled background too", () => {
    expect(activeDeclaration("background")).toBe("transparent");
    expect(activeDeclaration("font-weight")).toBe("600");
  });
});
