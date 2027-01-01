import { describe, expect, it, vi } from "vitest";

import { addedLines, sonarCloudOnlyGate } from "../check-sonarcloud-only-rules.mjs";
import {
  powershellComplexity,
  powershellNegations,
  uncheckedArguments,
} from "../lib/sonarcloud-only-rules.mjs";

const lines = (findings) => findings.map((finding) => finding.line);

describe("PowerShell negation", () => {
  it("finds ! as an operator and nothing in comments or strings", () => {
    const source = [
      "if (!$ok) { return }",
      "# !$ok",
      "<# !$a",
      "!$b #>",
      "Write-Host 'Stop!' \"Now! $x\"",
      "if (-not $ok -and $a -ne 1) { return }",
    ].join("\n");
    expect(lines(powershellNegations(source))).toEqual([1]);
  });
});

describe("PowerShell complexity", () => {
  const branches = (count) => "if ($a) { 1 }\n".repeat(count);

  it("reports a function over the limit at its first line", () => {
    const source = `function Small { ${branches(2)} }\nfunction Big {\n${branches(16)}}`;
    expect(powershellComplexity(source)).toEqual([
      expect.objectContaining({ message: "function Big scores 16, limit 15" }),
    ]);
  });

  it("weighs nesting", () => {
    const nested = `function Deep { ${"if ($a) { ".repeat(6)}${"}".repeat(6)} }`;
    expect(powershellComplexity(nested)[0].message).toContain("scores 21");
  });
});

describe("unchecked command-line values", () => {
  it.each([
    ["a direct argument", "spawn(process.execPath, [process.argv[2]]);"],
    ["a variable", "const file = process.argv[2];\nwriteFileSync(file + '.end', '');"],
    ["a joined path", "const [, , dir] = process.argv;\nrmSync(join(dir, 'x'));"],
    ["a helper's parameter", "function open(f) { new DatabaseSync(f); }\nopen(process.argv[3]);"],
    ["parsed options", "const { values } = parseArgs();\nexecFileSync('git', [values.ref]);"],
  ])("reports %s", (_name, source) => {
    expect(uncheckedArguments(source)).not.toEqual([]);
  });

  it.each([
    [
      "a value compared with a list",
      "const m = process.argv[2];\nif (!MODES.includes(m)) throw m;\nspawn('x', [m]);",
    ],
    [
      "a value matched by a pattern",
      "const r = process.argv[2];\nif (!REF.test(r)) throw r;\nexecFileSync('git', [r]);",
    ],
    ["a number made of it", "const n = Number(process.argv[2]);\nspawn('x', [`${n}`]);"],
    ["a fixed value", "writeFileSync('out.txt', process.argv[2]);"],
  ])("accepts %s", (_name, source) => {
    expect(uncheckedArguments(source)).toEqual([]);
  });
});

describe("added lines", () => {
  it("reads the new side of every hunk", () => {
    expect([...addedLines("@@ -1 +1,2 @@\n@@ -9,2 +11 @@\n@@ -3 +4,0 @@")]).toEqual([1, 2, 11]);
  });
});

describe("the gate before a push", () => {
  const run = (path, source) => (_git, args) => {
    let stdout = source;
    if (args.includes("-U0"))
      stdout = `diff --git a/${path} b/${path}\n+++ b/${path}\n@@ -0,0 +1,2 @@\n`;
    return { status: 0, stdout };
  };

  it("fails on a PowerShell finding", () => {
    expect(() => sonarCloudOnlyGate("base", run("a.ps1", "if (!$a) { }"))).toThrow(/a\.ps1:1/u);
  });

  it("only warns about a command-line value", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    sonarCloudOnlyGate("base", run("a.mjs", "rmSync(process.argv[2]);"));
    expect(log.mock.calls[0]?.[0]).toContain("a.mjs:1 unchecked-argument");
    log.mockRestore();
  });

  const big = `function Big {\n${"if ($a) { }\n".repeat(16)}}\n${"$x\n".repeat(3)}`;
  const edited = (line) => (_git, args) => ({
    status: 0,
    stdout: args.includes("-U0")
      ? `diff --git a/a.ps1 b/a.ps1\n+++ b/a.ps1\n@@ -1 +${String(line)} @@\n`
      : big,
  });

  it("counts a long function when one of its lines changed", () => {
    expect(() => sonarCloudOnlyGate("base", edited(9))).toThrow(/Big scores 16/u);
    expect(() => sonarCloudOnlyGate("base", edited(20))).not.toThrow();
  });

  it("counts a do loop once", () => {
    const loop = `function F { do { } while ($a)\n${"if ($a) { }\n".repeat(14)}}`;
    expect(powershellComplexity(loop)).toEqual([]);
  });

  it("refuses when the changed lines cannot be read", () => {
    expect(() => sonarCloudOnlyGate("base", () => ({ status: 1, stdout: "" }))).toThrow(/git -c/u);
  });
});
