import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "postcss";
import { expect, it } from "vitest";

const sheet = parse(readFileSync(join(import.meta.dirname, "ConnectorsMenu.module.css"), "utf8"));

function typography(selector: string): Record<string, string> {
  const values: Record<string, string> = {};
  sheet.walkRules(selector, (rule) => {
    rule.walkDecls(/^font(?:-size)?$/u, (declaration) => {
      values[declaration.prop] = declaration.value;
    });
  });
  return values;
}

it("scales connector labels and recovery actions with the reading size", () => {
  for (const selector of [".cmpPanel", ".cmpStatus", ".cmpEmpty", ".cmpError"]) {
    expect(typography(selector), selector).toEqual({ "font-size": "0.8125rem" });
  }
  expect(typography(".cmpRow")).toEqual({ font: "inherit" });
  expect(typography(".cmpLabel")).toEqual({});
  expect(typography(".cmpStatus .cmpManage")).toEqual({ "font-size": "inherit" });
});
