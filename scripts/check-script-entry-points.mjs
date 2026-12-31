import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { URL } from "node:url";

import { compareStrings } from "./lib/compare-strings.mjs";
import { scriptEntryComparisons } from "./lib/script-entry-comparisons.mjs";
import { startedDirectly } from "./lib/started-directly.mjs";

const ROOT = join(import.meta.dirname, "..");
const BASELINE = new URL("./lib/script-entry-comparisons-baseline.json", import.meta.url);

function isScript(path) {
  const segments = new Set(path.split("/"));
  return (
    /\.(?:[cm]?js|[cm]?ts)$/u.test(path) && !segments.has("__tests__") && !segments.has("fixtures")
  );
}

function identity(path, comparison) {
  return [path, comparison.getText().replaceAll(/\s+/gu, " ")].join("\t");
}

function findings(root, path, inventory) {
  const source = readFileSync(join(root, path), "utf8");
  return scriptEntryComparisons(source, path).flatMap((comparison) => {
    if (inventory.delete(identity(path, comparison))) return [];
    const { line } = comparison
      .getSourceFile()
      .getLineAndCharacterOfPosition(comparison.getStart());
    return [`${path}:${String(line + 1)} use startedDirectly(import.meta) for the CLI entry`];
  });
}

export function scriptEntryPointFailures(root, grandfathered) {
  const inventory = new Set(grandfathered);
  const problems = readdirSync(join(root, "scripts"), { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .filter(isScript)
    .sort(compareStrings)
    .flatMap((path) => findings(root, path, inventory));
  return [
    ...problems,
    ...[...inventory]
      .sort(compareStrings)
      .map((entry) => `remove obsolete entry allowance: ${entry}`),
  ];
}

function main() {
  const grandfathered = JSON.parse(readFileSync(BASELINE, "utf8"));
  const failures = scriptEntryPointFailures(ROOT, grandfathered);
  if (failures.length === 0) {
    console.log("script-entry-points: PASS");
    return 0;
  }
  console.error(`script-entry-points: FAIL\n${failures.join("\n")}`);
  return 1;
}

if (startedDirectly(import.meta)) process.exitCode = main();
