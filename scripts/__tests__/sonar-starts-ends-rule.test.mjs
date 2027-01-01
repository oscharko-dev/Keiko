import { Linter } from "eslint";
import { describe, expect, it } from "vitest";
import { summarise, createEngine, startsEndsRules } from "../check-sonar-rules.mjs";
import {
  KEIKO_SONAR_PLUGIN,
  STARTS_ENDS_RULE,
  addedLines,
  keikoSonarPlugin,
  onAddedLines,
} from "../sonar-starts-ends-rule.mjs";

const lint = (code) =>
  new Linter().verify(code, {
    plugins: { [KEIKO_SONAR_PLUGIN]: keikoSonarPlugin },
    rules: { [STARTS_ENDS_RULE]: "error" },
  });

describe("S6557 in the local Sonar check", () => {
  it.each([
    [String.raw`const E = /^node dist\/cli\/index\.js evaluate/u; E.test(command);`, "startsWith"],
    [String.raw`/\.test\.mjs$/u.test(name);`, "endsWith"],
    ["function f(x) { const P = /^refs/; return P.test(x); }", "startsWith"],
  ])("reports %s", (code, method) => {
    expect(lint(code).map((message) => message.message)).toEqual([
      `Use 'String#${method}' method instead.`,
    ]);
  });

  it.each([
    "/^a+/u.test(x);",
    "/^abc/i.test(x);",
    "/^abc$/u.test(x);",
    "/^a|b/u.test(x);",
    String.raw`/^\d/u.test(x);`,
    "/^abc/u.exec(x);",
    "let P = /^abc/u; P.test(x);",
    "x.test(y);",
  ])("leaves %s alone", (code) => {
    expect(lint(code)).toEqual([]);
  });

  // The repository's own config gives four scripts a plugin too. Under one name ESLint refused the
  // whole run before it read a file (PR 5064).
  it("reads the scripts the repository's own config gives another Sonar plugin", async () => {
    const [result] = await createEngine().lintText("export const value = 1;\n", {
      filePath: "scripts/check-sonar-pr-quality-gate.mjs",
    });
    expect(result.messages).toEqual([]);
  });

  it("is part of the engine the check runs, on the line that failed on GitHub", async () => {
    const code =
      "const EVALUATION = /^node dist\\/cli/u;\nexport const run = (c) => EVALUATION.test(c);\n";
    const results = await createEngine().lintText(code, {
      filePath: "scripts/sample-evaluation.mjs",
    });
    expect(summarise(results, () => code).map((finding) => finding.rule)).toContain(
      STARTS_ENDS_RULE,
    );
  });

  it("follows the quality profile of each language", () => {
    const profile = { typescript: ["S6557"], javascript: ["S1234"] };
    expect(startsEndsRules("typescript", profile)).toEqual({ [STARTS_ENDS_RULE]: "error" });
    expect(startsEndsRules("javascript", profile)).toEqual({});
    expect(startsEndsRules("javascript")).toEqual({ [STARTS_ENDS_RULE]: "error" });
  });

  it("reports added lines only", () => {
    const diff = "@@ -1,0 +2,2 @@\n+a\n+b\n@@ -9 +12 @@\n+c\n";
    expect([...addedLines(diff)]).toEqual([2, 3, 12]);
    const finding = (line, rule = STARTS_ENDS_RULE) => ({ line, rule, path: "a.mjs" });
    const kept = onAddedLines([finding(1), finding(2), finding(1, "sonarjs/x")], () => diff);
    expect(kept).toEqual([finding(2), finding(1, "sonarjs/x")]);
  });
});
