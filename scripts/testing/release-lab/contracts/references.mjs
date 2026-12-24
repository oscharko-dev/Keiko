import { createHash } from "node:crypto";
import { matchesGlob, posix } from "node:path";
import ts from "typescript";
import { parseDocument } from "yaml";
import {
  ROOT_TEST_GLOB,
  SCRIPT_TEST_GLOB,
  UI_TEST_GLOBS,
  workspaceTestGlobs,
} from "../../../lib/ci-test-selection.mjs";
import { driverModuleSource } from "./dispatch-source.mjs";
import { alwaysExits, exportedAssertion, hasAssertion, installedBinding } from "./installed.mjs";
import { requireProofSource } from "./proof-dependencies.mjs";
import { proofSlicer } from "./proof-slice.mjs";
import { requireRoute } from "./routes.mjs";

export function digest(text) {
  return createHash("sha256").update(text.replaceAll("\r\n", "\n")).digest("hex");
}

const DISABLED = new Set(["skip", "skipIf", "runIf", "todo", "fixme", "only", "fails", "fail"]);
const VITEST_GLOBS = [ROOT_TEST_GLOB, SCRIPT_TEST_GLOB, ...workspaceTestGlobs(null)];

function inTest(node) {
  for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
    if (
      ts.isCallExpression(ancestor) &&
      ["it", "test"].includes(registrationName(ancestor.expression))
    )
      return true;
  }
  return false;
}

function member(node) {
  if (ts.isPropertyAccessExpression(node))
    return { name: node.name.text, owner: node.expression.getText() };
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression))
    return { name: node.argumentExpression.text, owner: node.expression.getText() };
  if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
    const name = node.propertyName ?? node.name;
    if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return { name: name.text };
  }
}

const HOOKS = new Set(["beforeAll", "beforeEach", "afterAll", "afterEach"]);

function isHook(node) {
  if (!ts.isCallExpression(node)) return false;
  return HOOKS.has(member(node.expression)?.name ?? node.expression.getText());
}

const functionCache = new WeakMap();

// The functions of a file by name. A name declared twice stands for all of them.
function functionsNamed(tree, name) {
  if (!functionCache.has(tree)) {
    const names = new Map();
    const visit = (node) => {
      const body = ts.isVariableDeclaration(node) ? node.initializer : node;
      if (body && ts.isFunctionLike(body) && node.name && ts.isIdentifier(node.name))
        names.set(node.name.text, [...(names.get(node.name.text) ?? []), body]);
      ts.forEachChild(node, visit);
    };
    visit(tree);
    functionCache.set(tree, names);
  }
  return functionCache.get(tree).get(name) ?? [];
}

function rootName(expression) {
  if (ts.isIdentifier(expression)) return expression.text;
  return expression.expression && rootName(expression.expression);
}

// The functions a hook is given: inline, by name or inside a wrapper such as `guard(...)`.
function hookCallbacks(call) {
  return call.arguments.flatMap((argument) => {
    if (ts.isFunctionLike(argument)) return [argument];
    if (ts.isIdentifier(argument)) return functionsNamed(call.getSourceFile(), argument.text);
    return ts.isCallExpression(argument) ? hookCallbacks(argument) : [];
  });
}

// Follows the context of the case from the callbacks into constants and the helpers of this file.
// `names` starts with the runner and collects every name that stands for the context.
function followContext(callbacks) {
  const names = new Set(["test"]);
  const bodies = new Set(callbacks);
  const learn = (node) => {
    if (ts.isVariableDeclaration(node) && node.initializer && names.has(rootName(node.initializer)))
      names.add(node.name.getText());
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return;
    for (const body of functionsNamed(node.getSourceFile(), node.expression.text)) {
      bodies.add(body);
      for (const [index, argument] of node.arguments.entries())
        if (names.has(rootName(argument)) && body.parameters[index])
          names.add(body.parameters[index].name.getText());
    }
  };
  const visit = (node) => {
    learn(node);
    ts.forEachChild(node, visit);
  };
  for (const { parameters } of callbacks)
    for (const { name } of parameters) if (ts.isIdentifier(name)) names.add(name.text);
  for (const body of bodies) visit(body);
  return { names, bodies: [...bodies] };
}

// `options.skip` and `cursor.skip(10)` have nothing to do with the case. Only its own context counts.
function skipsCases(hook) {
  const callbacks = hookCallbacks(hook);
  const { names, bodies } = followContext(callbacks);
  const skips = (node) => {
    if (["skip", "fixme", "fail"].includes(member(node)?.name)) {
      const source = ts.isBindingElement(node) ? node.parent.parent : node;
      if (ts.isParameter(source)) return callbacks.includes(source.parent);
      if (names.has(rootName(source.initializer ?? source))) return true;
    }
    return Boolean(ts.forEachChild(node, skips));
  };
  return bodies.some(skips);
}

// A hook can skip every case of its own suite, but none of a sibling suite.
function hookSkips(node) {
  if (isHook(node)) return skipsCases(node);
  if (ts.isCallExpression(node) && /^(?:it|test|describe)\b/u.test(node.expression.getText()))
    return false;
  return Boolean(ts.forEachChild(node, hookSkips));
}

function disables(node, moduleScope) {
  const { name, owner } = member(node) ?? {};
  if (!DISABLED.has(name)) return false;
  if (name === "only" && owner !== undefined) return true;
  if (!moduleScope) return true;
  return ["skip", "fail", "fixme"].includes(name) && owner === "test" && !inTest(node);
}

// A runtime skip disqualifies the named case even on a host where the branch is normally inactive.
// An unrelated skipped sibling never supplies evidence.
function disabled(node, moduleScope = false) {
  if (disables(node, moduleScope)) return true;
  return ts.forEachChild(node, (child) => disabled(child, moduleScope));
}

function runtimeBindings(clause) {
  const bindings = clause?.namedBindings;
  if (!bindings || clause.isTypeOnly || !ts.isNamedImports(bindings)) return [];
  return bindings.elements.filter((item) => !item.propertyName && !item.isTypeOnly);
}

function namedImports(tree, moduleName) {
  const names = new Set();
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement) || statement.moduleSpecifier.text !== moduleName)
      continue;
    for (const item of runtimeBindings(statement.importClause)) names.add(item.name.text);
  }
  return names;
}

function plainCallback(body) {
  return body && (ts.isArrowFunction(body) || ts.isFunctionExpression(body));
}

function primitive(item) {
  if (ts.isAsExpression(item)) return primitive(item.expression);
  return (
    ts.isStringLiteral(item) ||
    ts.isNumericLiteral(item) ||
    item.kind === ts.SyntaxKind.TrueKeyword ||
    item.kind === ts.SyntaxKind.FalseKeyword ||
    (ts.isIdentifier(item) && item.text === "undefined")
  );
}

function staticRow(item) {
  if (primitive(item)) return true;
  if (ts.isArrayLiteralExpression(item))
    return item.elements.length > 0 && item.elements.every(primitive);
  if (!ts.isObjectLiteralExpression(item) || !item.properties.length) return false;
  return item.properties.every(
    (property) =>
      ts.isPropertyAssignment(property) &&
      ts.isIdentifier(property.name) &&
      primitive(property.initializer),
  );
}

function staticCases(argument) {
  if (argument && ts.isAsExpression(argument)) return staticCases(argument.expression);
  if (!argument || !ts.isArrayLiteralExpression(argument) || argument.elements.length === 0)
    return false;
  return argument.elements.every(staticRow);
}

// A reviewed table title refers to every row. Do not treat generated or empty tables as active.
function registrationName(expression) {
  if (!ts.isCallExpression(expression)) return expression.getText();
  const code = expression.expression.getText();
  if (
    !["it.each", "test.each", "describe.each"].includes(code) ||
    !staticCases(expression.arguments[0])
  )
    return "";
  return code.split(".")[0];
}

function registration(statement, bindings) {
  if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return;
  const call = statement.expression;
  const callee = registrationName(call.expression);
  const [title, body] = call.arguments;
  if (!title || !ts.isStringLiteralLike(title) || !plainCallback(body)) return;
  if (["it", "test"].includes(callee) && disabled(body)) return;
  const table = ts.isCallExpression(call.expression) ? call.expression.arguments[0] : undefined;
  if (bindings.has(callee.split(".")[0])) return { callee, title, body, table };
}

function proofLocals(body) {
  const bindings = new Map();
  if (!ts.isBlock(body)) return bindings;
  for (const statement of body.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations)
      if (ts.isIdentifier(declaration.name)) bindings.set(declaration.name.text, declaration.name);
  }
  function rejectAmbiguous(node) {
    if (ts.isIdentifier(node) && bindings.has(node.text) && bindings.get(node.text) !== node) {
      if (ts.isShorthandPropertyAssignment(node.parent) || isNamedDeclaration(node.parent, node))
        bindings.delete(node.text);
    }
    ts.forEachChild(node, rejectAmbiguous);
  }
  rejectAmbiguous(body);
  return new Map([...bindings.keys()].map((name, index) => [name, `__release_lab_local_${index}`]));
}

function isNamedDeclaration(parent, name) {
  if (parent.name !== name) return false;
  return (
    ts.isVariableDeclaration(parent) ||
    ts.isBindingElement(parent) ||
    ts.isParameter(parent) ||
    ts.isFunctionLike(parent) ||
    ts.isClassLike(parent)
  );
}

function isPublicName(parent, name) {
  if (parent.label === name || parent.propertyName === name) return true;
  return (
    parent.name === name &&
    (ts.isPropertyAccessExpression(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isMethodDeclaration(parent))
  );
}

function proofText(body, render) {
  const bindings = proofLocals(body);
  const result = ts.transform(body, [
    (context) => (root) => {
      function rewrite(node) {
        if (ts.isEmptyStatement(node) && ts.isBlock(node.parent)) return undefined;
        if (ts.isIdentifier(node) && !isPublicName(node.parent, node)) {
          const replacement = bindings.get(node.text);
          if (replacement) return context.factory.createIdentifier(replacement);
        }
        return ts.visitEachChild(node, rewrite, context);
      }
      return ts.visitNode(root, rewrite);
    },
  ]);
  try {
    return render(result.transformed[0]);
  } finally {
    result.dispose();
  }
}

function proofShape(body, table) {
  const print = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });
  const render = (node) => print.printNode(ts.EmitHint.Unspecified, node, body.getSourceFile());
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    true,
    ts.LanguageVariant.Standard,
    (table ? render(table) + "\n" : "") + proofText(body, render),
  );
  const tokens = [];
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan())
    tokens.push([
      token,
      token === ts.SyntaxKind.StringLiteral ? scanner.getTokenValue() : scanner.getTokenText(),
    ]);
  return digest(JSON.stringify(tokens));
}

// Only literal registrations executed at module scope or in an unconditional suite are admissible.
// Generated, conditional, skipped and helper-only cases need an explicit instrument of their own.
function collect(statements, bindings, titles, slice) {
  if (statements.some(hookSkips)) return;
  for (const statement of statements) {
    if (alwaysExits(statement)) break;
    const candidate = registration(statement, bindings);
    if (!candidate) continue;
    const { callee, title, body, table } = candidate;
    if (["describe", "test.describe"].includes(callee) && ts.isBlock(body.body)) {
      collect(body.body.statements, bindings, titles, slice);
    } else if (["it", "test"].includes(callee) && hasAssertion(body.body)) {
      const proof = { shape: proofShape(body.body, table), digest: () => slice(statement) };
      titles.set(title.text, [...(titles.get(title.text) ?? []), proof]);
    }
  }
}

function inspect(file, text) {
  if (!text) throw new Error(`missing file ${file}`);
  if (/^\.github\/workflows\/[a-z0-9-]+\.ya?ml$/u.test(file)) {
    if (parseDocument(text).errors.length) throw new Error(`invalid workflow dependency ${file}`);
    return { sha256: digest(text) };
  }
  const tree = ts.createSourceFile(
    file,
    text.replaceAll("\r\n", "\n"),
    ts.ScriptTarget.Latest,
    true,
  );
  if (tree.parseDiagnostics.length || disabled(tree, true))
    throw new Error(`invalid or inactive suite ${file}`);
  const framework = file.endsWith(".spec.ts") ? "@playwright/test" : "vitest";
  const bindings = namedImports(tree, framework);
  const titles = new Map();
  if (bindings.has("expect")) collect(tree.statements, bindings, titles, proofSlicer(tree));
  return { tree, titles, sha256: digest(text) };
}

function installedPath(file) {
  return (
    typeof file === "string" &&
    /^scripts\/testing\/release-lab\/[a-z0-9-]+\/[a-z0-9-]+\.mjs$/u.test(file)
  );
}

function casePath(file) {
  if (typeof file !== "string" || !/^[a-zA-Z0-9_./-]+$/u.test(file)) return false;
  const excluded = ["", ".", "..", "fixtures", "__fixtures__", "node_modules"];
  if (file.split("/").some((part) => excluded.includes(part))) return false;
  if (/^tests\/e2e\/.+\.spec\.ts$/u.test(file)) return true;
  const globs = file.startsWith("packages/keiko-ui/") ? UI_TEST_GLOBS : VITEST_GLOBS;
  return globs.some((glob) => matchesGlob(file, glob));
}

function checkPath(file, surface, entry) {
  if (entry !== undefined) {
    if (!installedPath(file)) throw new Error("expected an installed lab module");
    return;
  }
  if (!casePath(file)) throw new Error("expected an active repository test path");
  if (surface === "archive") throw new Error("archive proof requires real folder archives");
  if (surface === "binary") throw new Error("binary proof requires an installed instrument");
  if (surface === "browser") throw new Error("browser proof requires an installed instrument");
  if (surface !== "support" && file.endsWith(".spec.ts"))
    throw new Error("development browser journeys are supporting references");
}

function runner(reference, file) {
  const { entryPath, entrySha256 } = reference;
  if (!installedPath(entryPath) || entryPath === reference.path)
    throw new Error("expected a separate installed lab runner");
  const { tree } = file(entryPath, entrySha256);
  const source = "./" + reference.path.split("/").at(-1);
  if (entryPath.split("/").at(-2) !== reference.path.split("/").at(-2))
    throw new Error(`expected a sibling runner for ${reference.title}`);
  return { tree, path: entryPath, imports: namedImports(tree, source) };
}

function verifyAssertionImport(caller, { name, source }, file, ancestors) {
  if (typeof source !== "string" || !source.startsWith("."))
    throw new Error(`unreviewed installed assertion import ${name} in ${caller}`);
  const path = posix.join(posix.dirname(caller), source);
  const key = `${path}#${name}`;
  if (ancestors.has(key)) throw new Error(`cyclic installed assertion ${key}`);
  const { tree } = requireProofSource(path, file);
  const context = assertionContext(tree, file, new Set(ancestors).add(key));
  if (!exportedAssertion(tree, name, context))
    throw new Error(`unbound installed failure assertion ${key}`);
}

function assertionContext(tree, file, ancestors = new Set()) {
  return {
    matchers: namedImports(tree, "@playwright/test").has("expect"),
    verify: (caller, binding) => verifyAssertionImport(caller, binding, file, ancestors),
  };
}

function readInstalledReference(options) {
  const { reference, surface, companion, tree, file, catalog } = options;
  const { path, title, entryPath } = reference;
  const mocks = requireRoute(reference, file, surface, catalog);
  const body = installedBinding(
    reference,
    tree,
    entryPath === undefined ? undefined : runner(reference, file),
    companion?.path === path ? companion.title : undefined,
    assertionContext(tree, file),
  );
  return { id: `${path} — ${title}`, shape: proofShape(body), mocks };
}

// The fingerprint of one named test, for the inventory and for the checker's own controls.
export function testProof(path, text, title) {
  return namedProof(inspect(path, text), `${path} — ${title}`, title).digest();
}

function namedProof({ titles }, id, title) {
  const choices = titles.get(title);
  if (choices?.length !== 1) throw new Error(`unbound, inactive or ambiguous test ${id}`);
  return choices[0];
}

function readTestReference(reference, load) {
  const { path, title, labId, entryPath, entrySha256, sha256, proofSha256 } = reference;
  if ([labId, entryPath, entrySha256, sha256].some((value) => value !== undefined))
    throw new Error("installed evidence requires a named entry");
  const id = `${path} — ${title}`;
  const proof = namedProof(load(path), id, title);
  const digest = proof.digest();
  if (proofSha256 !== digest) throw new Error(`review changed test proof ${id}, now ${digest}`);
  return { id, shape: proof.shape, mocks: [] };
}

export function referenceChecker(readSource) {
  const cache = new Map();
  let catalog;
  function load(path) {
    if (!cache.has(path)) cache.set(path, inspect(path, readSource(path)));
    return cache.get(path);
  }
  function file(path, sha256, select) {
    const actual = load(path);
    const fingerprint = select ? digest(select(actual.tree)) : actual.sha256;
    if (sha256 !== fingerprint) throw new Error(`review changed case file ${path}`);
    return actual;
  }
  return (reference, surface, companion) => {
    if (!reference?.title) throw new Error("missing named test or control");
    const { path, entry, sha256 } = reference;
    checkPath(path, surface, entry);
    if (entry === undefined) return readTestReference(reference, load);
    const { tree } = file(path, sha256);
    catalog ??= readDriverCatalog(readSource);
    return readInstalledReference({ reference, surface, companion, tree, file, catalog });
  };
}

function readDriverCatalog(readSource) {
  const root = "scripts/testing/release-lab/qualification/";
  const catalog = JSON.parse(readSource(root + "plans.json"));
  if (!Array.isArray(catalog?.cases) || !catalog.drivers || Array.isArray(catalog.drivers))
    throw new Error("invalid installed lab catalog");
  const generated = readSource(root + "driver-modules.generated.mjs").replaceAll("\r\n", "\n");
  if (generated !== driverModuleSource(catalog.drivers))
    throw new Error("stale release-lab module registry");
  return catalog;
}
