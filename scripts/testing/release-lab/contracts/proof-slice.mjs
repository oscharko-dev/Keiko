import { createHash } from "node:crypto";
import ts from "typescript";

// The parts of a test file that decide what one named test proves: its registration, the suites
// around it with their parameters, hooks and setup, every declaration or import it reaches by name,
// and the test doubles of the whole file. Edits to other tests stay outside. Names are matched
// without tracking shadowing, so an ambiguous name adds text. State that another test leaves behind
// and code in imported files are not visible here.
const FILE_WIDE_DOUBLES = new Set(["mock", "doMock", "unmock", "doUnmock", "hoisted"]);
const ENVIRONMENT = /@(?:vitest|jest)-environment(?:-options)?[^\n]*/gu;
const REGISTRATION =
  /^(?:it|test|describe|test\.describe)(?:\.(?:each|for|only|skip|skipIf|runIf|todo|fails|fixme|concurrent|sequential|serial|parallel))*$/u;

function calleeName(expression) {
  return ts.isCallExpression(expression)
    ? calleeName(expression.expression)
    : expression.getText().replaceAll(/\s/gu, "");
}

function registersCase(statement) {
  if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression))
    return false;
  const { expression, arguments: parameters } = statement.expression;
  return (
    REGISTRATION.test(calleeName(expression)) &&
    parameters.some((item) => ts.isFunctionLike(item)) &&
    !ts.isFunctionLike(parameters[0])
  );
}

// The `name` of `object.name` and of `{ name: value }` refers to no declaration.
function isLabel(node) {
  const { parent } = node;
  return (
    (ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent)) &&
    parent.name === node
  );
}

function bindingNames(name) {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap((item) =>
    ts.isBindingElement(item) ? bindingNames(item.name) : [],
  );
}

function importedNames(statement) {
  const clause = statement.importClause;
  const bindings = clause?.namedBindings;
  const elements = bindings && ts.isNamedImports(bindings) ? bindings.elements : [];
  const namespace = bindings && ts.isNamespaceImport(bindings) ? [bindings] : [];
  return [...(clause?.name ? [clause] : []), ...namespace, ...elements];
}

function importText(statement, part) {
  return `import ${part.getText()} from ${statement.moduleSpecifier.text}`;
}

function declarationEntries(statement, print) {
  if (ts.isImportDeclaration(statement))
    return importedNames(statement).map((part) => [
      part.name.text,
      {
        text: ts.isImportClause(part)
          ? importText(statement, part.name)
          : importText(statement, part),
      },
    ]);
  const entry = { text: print(statement), node: statement };
  if (ts.isVariableStatement(statement))
    return statement.declarationList.declarations
      .flatMap((item) => bindingNames(item.name))
      .map((name) => [name, entry]);
  return statement.name && ts.isIdentifier(statement.name) ? [[statement.name.text, entry]] : [];
}

// Vitest's own helpers answer to both names.
const VITEST_HELPERS = new Set(["vi", "vitest"]);

function isFileWideDouble(node) {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    VITEST_HELPERS.has(node.expression.expression.getText()) &&
    FILE_WIDE_DOUBLES.has(node.expression.name.text)
  );
}

// Vitest hoists module mocks over the whole file, even from inside another test.
function fileWideDoubles(node, found = []) {
  if (isFileWideDouble(node)) found.push(node);
  else
    ts.forEachChild(node, (child) => {
      fileWideDoubles(child, found);
    });
  return found;
}

function writes(node) {
  if (ts.isDeleteExpression(node)) return true;
  if (ts.isBinaryExpression(node)) {
    const { kind } = node.operatorToken;
    return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
  }
  if (!ts.isPrefixUnaryExpression(node) && !ts.isPostfixUnaryExpression(node)) return false;
  const { PlusPlusToken, MinusMinusToken } = ts.SyntaxKind;
  return node.operator === PlusPlusToken || node.operator === MinusMinusToken;
}

// The body of `(() => { ... })()` runs with the declaration that calls it.
function calledInPlace(node) {
  if (!ts.isCallExpression(node)) return;
  let callee = node.expression;
  while (ts.isParenthesizedExpression(callee)) callee = callee.expression;
  return ts.isArrowFunction(callee) || ts.isFunctionExpression(callee) ? callee.body : undefined;
}

// A declaration can write state, install a spy or run a static block without any test naming it.
function actsWhenDeclared(node) {
  if (ts.isClassStaticBlockDeclaration(node)) return true;
  if (ts.isFunctionLike(node)) return false;
  if (ts.isIdentifier(node) && VITEST_HELPERS.has(node.text)) return true;
  if (writes(node)) return true;
  const body = calledInPlace(node);
  if (body && actsWhenDeclared(body)) return true;
  return ts.forEachChild(node, actsWhenDeclared) ?? false;
}

// A plain call, an immediately invoked function or a static initializer runs code as the file loads.
function runsCode(node) {
  if (ts.isCallExpression(node) || ts.isNewExpression(node)) return true;
  if (ts.isTaggedTemplateExpression(node)) return true;
  if (ts.isFunctionLike(node)) return false;
  if (
    ts.isPropertyDeclaration(node) &&
    !(ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Static)
  )
    return false;
  return ts.forEachChild(node, runsCode) ?? false;
}

// How often the file mentions each name, its own declaration included.
function nameMentions(node, mentions = new Map()) {
  if (ts.isIdentifier(node) && !isLabel(node))
    mentions.set(node.text, (mentions.get(node.text) ?? 0) + 1);
  ts.forEachChild(node, (child) => {
    nameMentions(child, mentions);
  });
  return mentions;
}

// A declaration that no other code names can only matter through the code it runs.
function runsUnnamed(statement, entries, mentions) {
  return entries.every(([name]) => mentions.get(name) === 1) && runsCode(statement);
}

function describeScope(statements, print, mentions) {
  const declared = new Map();
  const setup = [];
  for (const statement of statements) {
    if (registersCase(statement)) continue;
    const entries = declarationEntries(statement, print);
    for (const [name, entry] of entries) declared.set(name, [...(declared.get(name) ?? []), entry]);
    if (
      !entries.length ||
      (!ts.isImportDeclaration(statement) &&
        (actsWhenDeclared(statement) || runsUnnamed(statement, entries, mentions)))
    )
      setup.push(statement);
  }
  return { declared, setup };
}

// The body of a surrounding suite is walked as a scope. Its title, table and parameters belong to
// the proof.
function enclosing(statement, scopeOf) {
  const scopes = [];
  const suites = [];
  for (let node = statement.parent; node; node = node.parent) {
    if (ts.isSourceFile(node) || ts.isBlock(node)) scopes.unshift(scopeOf(node));
    if (ts.isCallExpression(node))
      suites.unshift(
        node.expression,
        ...node.arguments.flatMap((item) => (ts.isFunctionLike(item) ? item.parameters : [item])),
      );
  }
  return { scopes, suites };
}

function referencedNames(node, names = new Set()) {
  if (ts.isIdentifier(node) && !isLabel(node)) names.add(node.text);
  ts.forEachChild(node, (child) => {
    referencedNames(child, names);
  });
  return names;
}

function reachedDeclarations(roots, scopes) {
  const reached = new Set();
  const names = new Set(roots.flatMap((node) => [...referencedNames(node)]));
  for (const name of names)
    for (const entry of scopes.flatMap(({ declared }) => declared.get(name) ?? [])) {
      if (reached.has(entry)) continue;
      reached.add(entry);
      if (entry.node) for (const next of referencedNames(entry.node)) names.add(next);
    }
  return [...reached].map(({ text }) => text).sort();
}

/** Returns a function that fingerprints the proof of one test registration in `tree`. */
export function proofSlicer(tree) {
  const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });
  const print = (node) => printer.printNode(ts.EmitHint.Unspecified, node, tree);
  const cache = new Map();
  const mentions = nameMentions(tree);
  const scopeOf = (node) => {
    if (!cache.has(node)) cache.set(node, describeScope(node.statements, print, mentions));
    return cache.get(node);
  };
  const environment = tree.text.match(ENVIRONMENT) ?? [];
  const doubles = fileWideDoubles(tree);
  return (statement) => {
    const { scopes, suites } = enclosing(statement, scopeOf);
    const executed = [...suites, ...scopes.flatMap(({ setup }) => setup), ...doubles, statement];
    const parts = [environment, executed.map(print), reachedDeclarations(executed, scopes)];
    return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  };
}
