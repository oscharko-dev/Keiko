import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { scriptEntryPointFailures } from "../check-script-entry-points.mjs";
import { scriptEntryComparisons } from "../lib/script-entry-comparisons.mjs";
import { startedDirectly } from "../lib/started-directly.mjs";

describe("script entry point guard", () => {
  it("uses Node's entry flag even when an eval argument names the imported module", () => {
    expect(startedDirectly({ main: false, url: import.meta.url }, import.meta.filename)).toBe(
      false,
    );
    expect(startedDirectly({ main: true, url: import.meta.url }, "other")).toBe(true);
    expect(startedDirectly(import.meta.url, import.meta.filename)).toBe(true);
    expect(startedDirectly({ url: import.meta.url }, "missing-file.mjs")).toBe(false);
  });

  it.each([
    "if (import.meta.url === pathToFileURL(process.argv[1]).href) main();",
    "if (process.argv[1]?.endsWith('entry.mjs')) main();",
    "const entry = process.argv.at(1); if (resolve(entry) !== import.meta.filename) return;",
    "const target = fileURLToPath(import.meta.url); if (target === process.argv[1]) main();",
    "const args = process.argv; if (args[1] === __filename) main();",
    "const [, entry] = process.argv; if (import.meta.url === pathToFileURL(entry).href) main();",
    "if (checksOwnEntry(process.argv[1], import.meta.url)) main();",
    "import { argv as cli } from 'node:process'; if (import.meta.filename === cli[1]) main();",
    "import * as node from 'node:process'; if (import.meta.filename === node.argv[1]) main();",
  ])("rejects a manual comparison in %s", (source) => {
    expect(scriptEntryComparisons(source, "scripts/entry.mjs")).toHaveLength(1);
  });

  it.each([
    "if (startedDirectly(import.meta)) main();",
    "if (startedDirectly(import.meta.url)) main();",
    "const arg = process.argv[1]; if (arg === '--verify') verify();",
    "const script = process.argv[1]; await import(script);",
    'const nodeProgram = "if (process.argv[1] === import.meta.filename) main();";',
    "const args = process.argv; function comparesInput(args) { return import.meta.filename === args[1]; }",
  ])("accepts a shared guard or unrelated use in %s", (source) => {
    expect(scriptEntryComparisons(source, "scripts/entry.mjs")).toEqual([]);
  });

  it("allows only the recorded instance of a locked comparison", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-script-entry-"));
    const directory = join(root, "scripts", "testing");
    const legacy = "import.meta.url === pathToFileURL(process.argv[1]).href";
    const baseline = [`scripts/testing/legacy.mjs\t${legacy}`];
    try {
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "legacy.mjs"), `if (${legacy}) main();\n`);
      expect(scriptEntryPointFailures(root, baseline)).toEqual([]);
      writeFileSync(
        join(directory, "legacy.mjs"),
        `if (${legacy}) main();\nif (${legacy}) main();\n`,
      );
      expect(scriptEntryPointFailures(root, baseline)).toEqual([
        "scripts/testing/legacy.mjs:2 use startedDirectly(import.meta) for the CLI entry",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
