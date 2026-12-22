// Which tests only read the repository, so that the quick check before a push can run them
// (docs/qa/local-ci.md). They guard the sources themselves, and one of them failing on GitHub costs a
// whole run. A rule, not a list: a new guard is included by itself.

import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

/** Where the guards of the repository live. */
export const GUARD_FOLDERS = Object.freeze([
  "scripts/__tests__",
  "tests/architecture",
  "tests/design-system",
  "tests/qa",
  "tests/scripts",
]);

// A guard that needs a program, or that lives among a package's own tests, says so itself.
export const MARKED = /^\/\/ quick-check: guard\b/mu;

const SOCKETS = /^(?:node:)?(?:net|tls|dgram|http|https|http2)$/u;
const PROCESSES = /^(?:node:)?child_process$/u;

/** The TypeScript of the checkout, which parses every test file; this module's own as a fallback. */
export function typescriptOf(cwd) {
  try {
    return createRequire(resolve(cwd, "package.json"))("typescript");
  } catch {
    return createRequire(import.meta.url)("typescript");
  }
}

/** The names a declaration binds from `child_process`: functions, or the module as a whole. */
function boundNames(ts, clause) {
  if (clause === undefined || clause.isTypeOnly) return [];
  const { name, namedBindings } = clause;
  const whole = name === undefined ? [] : [name.text];
  if (namedBindings === undefined) return whole;
  if (ts.isNamespaceImport(namedBindings)) return [...whole, namedBindings.name.text];
  const values = namedBindings.elements.filter((element) => !element.isTypeOnly);
  return [...whole, ...values.map((element) => element.name.text)];
}

// `vi.mock` names a module too, and starts nothing.
const LOADERS = new Set(["require", "importActual", "importOriginal", "getBuiltinModule"]);

const CREATE = "createRequire";

/** Whether an expression is `createRequire(…)` or `module.createRequire(…)`. */
function createsRequire(ts, expression) {
  if (expression === undefined || !ts.isCallExpression(expression)) return false;
  const callee = expression.expression;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text === CREATE;
  return ts.isIdentifier(callee) && callee.text === CREATE;
}

function loads(ts, expression, loaders) {
  if (expression.kind === ts.SyntaxKind.ImportKeyword) return true;
  if (ts.isIdentifier(expression)) return loaders.has(expression.text);
  if (ts.isPropertyAccessExpression(expression)) return LOADERS.has(expression.name.text);
  return createsRequire(ts, expression);
}

/** The names that load a module: the known ones and every `createRequire` result of the file. */
function loaderNames(ts, file) {
  const names = new Set(LOADERS);
  const visit = (node) => {
    const declares = ts.isVariableDeclaration(node) && ts.isIdentifier(node.name);
    if (declares && createsRequire(ts, node.initializer)) names.add(node.name.text);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return names;
}

/** The module a node imports while running, `require` and its relatives included. */
function lateImport(ts, node, loaders) {
  if (!ts.isCallExpression(node) || !loads(ts, node.expression, loaders)) return undefined;
  const [first] = node.arguments;
  return first && ts.isStringLiteralLike(first) ? first.text : undefined;
}

/** The module handed on as a whole: `export … from` and `import x = require(…)`. */
function passedOn(ts, node) {
  if (ts.isExportDeclaration(node) && !node.isTypeOnly) return node.moduleSpecifier?.text;
  if (!ts.isImportEqualsDeclaration(node) || node.isTypeOnly) return undefined;
  return ts.isExternalModuleReference(node.moduleReference)
    ? node.moduleReference.expression.text
    : undefined;
}

function startsGit(ts, node) {
  const [program] = node.arguments;
  return program !== undefined && ts.isStringLiteralLike(program) && program.text === "git";
}

/** Whether every use of an imported name is a call that starts Git, and there is such a call. */
function startsOnlyGit(ts, file, names) {
  let calls = 0;
  let other = false;
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) return;
    if (ts.isIdentifier(node) && names.has(node.text)) {
      // `spawnSync(…)` or `childProcess.spawnSync(…)`; anything else hands the function on.
      const { parent } = node;
      const member = ts.isPropertyAccessExpression(parent) && parent.expression === node;
      const called = member ? parent : node;
      const call = called.parent;
      if (ts.isCallExpression(call) && call.expression === called && startsGit(ts, call))
        calls += 1;
      else other = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return calls > 0 && !other;
}

function noteStatic(ts, node, found) {
  if (!ts.isImportDeclaration(node) || node.importClause?.isTypeOnly) return;
  const { text } = node.moduleSpecifier;
  if (SOCKETS.test(text)) found.sockets = true;
  if (!PROCESSES.test(text)) return;
  found.processes = true;
  for (const name of boundNames(ts, node.importClause)) found.names.add(name);
}

/** What a parsed file imports: whether it opens sockets, and the names bound from `child_process`. */
function importsOf(ts, file) {
  const found = { sockets: false, late: false, names: new Set(), processes: false };
  const loaders = loaderNames(ts, file);
  const visit = (node) => {
    const late = lateImport(ts, node, loaders) ?? passedOn(ts, node);
    if (late !== undefined && SOCKETS.test(late)) found.sockets = true;
    if (late !== undefined && PROCESSES.test(late)) found.late = true;
    noteStatic(ts, node, found);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/**
 * The file itself opens no socket and starts no program other than Git, which the guards ask for the
 * tracked files. What a helper it imports does is not followed.
 */
export function onlyReads(ts, source) {
  const file = ts.createSourceFile("guard.ts", source, ts.ScriptTarget.Latest, true);
  const { sockets, late, names, processes } = importsOf(ts, file);
  if (sockets || late) return false;
  return !processes || startsOnlyGit(ts, file, names);
}

// What `vitest.config.ts` collects there; any other file would be counted and never run.
function collected(folder) {
  if (folder.startsWith("scripts/")) return /\.test\.mjs$/u;
  return folder.startsWith("packages/keiko-editor/") ? /\.test\.tsx?$/u : /\.test\.ts$/u;
}

function testFiles(cwd, folder) {
  try {
    return readdirSync(join(cwd, folder), { recursive: true })
      .map((name) => `${folder}/${String(name).replaceAll("\\", "/")}`)
      .filter((file) => collected(folder).test(file));
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
    throw error;
  }
}

function packageSources(cwd) {
  try {
    // The root test run leaves `keiko-ui` to its own.
    return readdirSync(join(cwd, "packages"))
      .filter((name) => name !== "keiko-ui")
      .map((name) => `packages/${name}/src`);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

/**
 * The test files to run: `reading` from the guard folders, `marked` from the packages. `others` are
 * the files of the guard folders that are left to the full runs.
 */
export function readingTests(cwd) {
  const ts = typescriptOf(cwd);
  const read = (file) => readFileSync(join(cwd, file), "utf8");
  const reading = [];
  const others = [];
  for (const file of GUARD_FOLDERS.flatMap((folder) => testFiles(cwd, folder))) {
    const source = read(file);
    (MARKED.test(source) || onlyReads(ts, source) ? reading : others).push(file);
  }
  const marked = packageSources(cwd)
    .flatMap((folder) => testFiles(cwd, folder))
    .filter((file) => MARKED.test(read(file)));
  return { reading: reading.toSorted(), others: others.toSorted(), marked: marked.toSorted() };
}
