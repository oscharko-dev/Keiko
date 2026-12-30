import { globSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

import { scopedScriptGuards, scopedSourcePaths } from "../lib/ci-test-selection.mjs";

// A selector fixture can name a hypothetical change. An import or a file read binds a skipped
// guard to that source. Adding an edge here requires widening the plan or withdrawing the path.
const readers = new Set([
  "import",
  "importActual",
  "importOriginal",
  "require",
  "readFile",
  "readFileSync",
  "createReadStream",
  "open",
  "openSync",
]);

function directInput(node, names) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isNewExpression(node) && node.expression.getText() === "URL") return node.arguments?.[0];
  if (!ts.isCallExpression(node)) return undefined;
  return names.has(node.expression.getText().split(".").at(-1)) ? node.arguments[0] : undefined;
}

// A repo-relative path, a path assembled with join/resolve, or a compiled ESM specifier.
// Reject an ambiguous basename too. Dynamic enumeration still needs the full control run.
function mentionsSource(expression, file) {
  const name = basename(file).replace(/\.tsx?$/u, "");
  const path = expression.getText().replaceAll("\\", "/").replaceAll(/["'`]/gu, "");
  return [basename(file), name + ".js", name + ".jsx", name].some(
    (part) => path === part || path.endsWith("/" + part),
  );
}

function readScope(input, file, bindings, seen = new Set()) {
  if (seen.has(input)) return false;
  seen.add(input);
  if (ts.isIdentifier(input)) {
    const values = bindings.get(input.text) ?? [];
    return values.some((value) => readScope(value, file, bindings, seen));
  }
  if (ts.isStringLiteralLike(input) || ts.isTemplateExpression(input))
    return mentionsSource(input, file);
  return Boolean(ts.forEachChild(input, (part) => readScope(part, file, bindings, seen)));
}

// A test callback can read a binding declared later in the module. Collect the declarations
// and imported names before inspecting the consumers, regardless of textual order.
function guardInputs(file) {
  const bindings = new Map();
  const names = new Set(readers);
  function collect(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const values = bindings.get(node.name.text) ?? [];
      bindings.set(node.name.text, [...values, node.initializer]);
    }
    if (ts.isImportSpecifier(node) && readers.has(node.propertyName?.text)) {
      names.add(node.name.text);
    }
    ts.forEachChild(node, collect);
  }
  collect(file);
  return { bindings, names };
}

function reads(text, paths) {
  const relevant = paths.filter((path) => text.includes(basename(path).replace(/\.tsx?$/u, "")));
  if (relevant.length === 0) return [];
  const file = ts.createSourceFile("guard.mjs", text, ts.ScriptTarget.Latest, true);
  const hits = new Set();
  const { bindings, names } = guardInputs(file);
  function visit(node) {
    const input = directInput(node, names);
    if (input) {
      for (const candidate of relevant) {
        if (readScope(input, candidate, bindings)) hits.add(candidate);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return [...hits];
}

it("keeps skipped script tests independent of the reviewed workspace sources", () => {
  const paths = scopedSourcePaths();
  expect(paths.length).toBeGreaterThan(0);
  const selected = new Set(scopedScriptGuards([]));
  const owners = globSync("scripts/__tests__/**/*.mjs")
    .filter((file) => !selected.has(file.replaceAll("\\", "/")))
    .flatMap((file) =>
      reads(readFileSync(file, "utf8"), paths).map((source) => ({ file, source })),
    );
  expect(owners).toEqual([]);
});

it("distinguishes a selected path from a consumed one", () => {
  const [file] = scopedSourcePaths();
  const literal = JSON.stringify(file);
  expect(reads(`selectPackages(graph, [${literal}]);`, [file])).toEqual([]);
  expect(reads(`import "../unrelated-${basename(file)}";`, [file])).toEqual([]);
  expect(reads(`const name = "${basename(file)}"; readFile(join(root, name));`, [file])).toEqual([
    file,
  ]);
  expect(reads(`const path = ${literal}; fs.readFileSync(path);`, [file])).toEqual([file]);
  const segments = file.split("/").map((part) => JSON.stringify(part));
  expect(reads(`readFile(join(root, ${segments.join(", ")}))`, [file])).toEqual([file]);
  expect(reads(`import "../${file.replace(/\.tsx?$/u, ".js")}";`, [file])).toEqual([file]);
});

it.each([
  "it('uses the file', () => readFileSync(target)); const target = INPUT;",
  "import { readFile as load } from 'node:fs/promises'; await load(INPUT);",
  "import { readFileSync as load } from 'node:fs'; load(INPUT);",
  "await vi.importActual(INPUT);",
])("detects an input across declarations in %s", (code) => {
  const [file] = scopedSourcePaths();
  expect(reads(code.replace("INPUT", JSON.stringify(file)), [file])).toEqual([file]);
});
