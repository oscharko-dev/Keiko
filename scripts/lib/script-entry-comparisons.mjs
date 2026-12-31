import { basename } from "node:path";

import ts from "typescript";

const EQUALITY = new Set([
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
]);

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

function scopeOf(node) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isBlock(parent) || ts.isSourceFile(parent) || ts.isFunctionLike(parent)) return parent;
  }
  return undefined;
}

function bindingValue(node) {
  if (ts.isVariableDeclaration(node) || ts.isParameter(node)) return node.initializer;
  if (ts.isBindingElement(node) && ts.isArrayBindingPattern(node.parent)) return node;
  if (ts.isImportSpecifier(node)) return node;
  return undefined;
}

function declaresName(node) {
  return (
    ts.isVariableDeclaration(node) ||
    ts.isParameter(node) ||
    ts.isBindingElement(node) ||
    ts.isImportSpecifier(node) ||
    ts.isNamespaceImport(node) ||
    ts.isImportClause(node)
  );
}

function bindingsOf(source) {
  const bindings = new Map();
  walk(source, (node) => {
    if (!declaresName(node) || node.name === undefined || !ts.isIdentifier(node.name)) return;
    const scope = scopeOf(node);
    const names = bindings.get(scope) ?? new Map();
    names.set(node.name.text, node);
    bindings.set(scope, names);
  });
  return bindings;
}

function declarationOf(node, bindings) {
  if (!ts.isIdentifier(node)) return undefined;
  for (let scope = scopeOf(node); scope; scope = scopeOf(scope)) {
    const declaration = bindings.get(scope)?.get(node.text);
    if (declaration) return declaration;
  }
  return undefined;
}

function mentions(node, predicate, bindings, seen = new Set()) {
  if (seen.has(node)) return false;
  seen.add(node);
  if (predicate(node)) return true;
  const declaration = declarationOf(node, bindings);
  const initializer = declaration && bindingValue(declaration);
  if (initializer && mentions(initializer, predicate, bindings, seen)) return true;
  return (
    ts.forEachChild(node, (child) => mentions(child, predicate, bindings, seen) || undefined) ===
    true
  );
}

function comesFromProcess(node) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isImportDeclaration(parent)) {
      const source = parent.moduleSpecifier;
      return ts.isStringLiteral(source) && ["process", "node:process"].includes(source.text);
    }
  }
  return false;
}

function isProcessIdentifier(node, bindings) {
  if (!ts.isIdentifier(node)) return false;
  const declaration = declarationOf(node, bindings);
  if (declaration === undefined) return node.text === "process";
  return (
    (ts.isImportClause(declaration) || ts.isNamespaceImport(declaration)) &&
    comesFromProcess(declaration)
  );
}

function isProcessArgv(node, bindings) {
  if (ts.isImportSpecifier(node)) {
    return (node.propertyName ?? node.name).text === "argv" && comesFromProcess(node);
  }
  return (
    ts.isPropertyAccessExpression(node) &&
    node.name.text === "argv" &&
    isProcessIdentifier(node.expression, bindings)
  );
}

function mentionsProcessArgv(node, bindings) {
  return mentions(node, (child) => isProcessArgv(child, bindings), bindings);
}

function destructuresFirstArgument(node, bindings) {
  const pattern = node.parent;
  if (!ts.isArrayBindingPattern(pattern) || pattern.elements.indexOf(node) !== 1) return false;
  const initializer = pattern.parent.initializer;
  return initializer !== undefined && mentionsProcessArgv(initializer, bindings);
}

function isFirstArgument(node, bindings) {
  if (ts.isBindingElement(node)) return destructuresFirstArgument(node, bindings);
  if (ts.isElementAccessExpression(node)) {
    return (
      node.argumentExpression.getText() === "1" && mentionsProcessArgv(node.expression, bindings)
    );
  }
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === "at" &&
    node.arguments[0]?.getText() === "1" &&
    mentionsProcessArgv(node.expression.expression, bindings)
  );
}

function isModuleName(node, fileName) {
  if (ts.isMetaProperty(node)) return node.keywordToken === ts.SyntaxKind.ImportKeyword;
  if (ts.isIdentifier(node)) return node.text === "__filename";
  return ts.isStringLiteralLike(node) && basename(node.text.replaceAll("\\", "/")) === fileName;
}

function comparedOperands(node) {
  if (ts.isBinaryExpression(node) && EQUALITY.has(node.operatorToken.kind)) {
    return [node.left, node.right];
  }
  if (!ts.isCallExpression(node)) return undefined;
  if (
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === "endsWith" &&
    node.arguments.length === 1
  ) {
    return [node.expression.expression, node.arguments[0]];
  }
  if (
    ts.isIfStatement(node.parent) &&
    node.parent.expression === node &&
    node.arguments.length === 2
  ) {
    return node.arguments;
  }
  return undefined;
}

/** Source comparisons between Node's first argument and this module's identity. */
export function scriptEntryComparisons(text, path) {
  if (!text.includes("argv")) return [];
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const fileName = basename(path);
  const bindings = bindingsOf(source);
  const usesArgv = (node) => mentions(node, (child) => isFirstArgument(child, bindings), bindings);
  const usesModule = (node) => mentions(node, (child) => isModuleName(child, fileName), bindings);
  const comparisons = [];
  walk(source, (node) => {
    const operands = comparedOperands(node);
    if (!operands) return;
    const [left, right] = operands;
    if ((usesArgv(left) && usesModule(right)) || (usesArgv(right) && usesModule(left))) {
      comparisons.push(node);
    }
  });
  return comparisons;
}
