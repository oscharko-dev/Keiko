// A file that a person reads by name carries the icon of its type (design-system/files.html#named).
// The line patterns of the gate saw only an attachment's name, so twenty-odd other places wrote a
// bare path and stayed green. This reads the syntax tree instead: every JSX child that names a file
// needs the file's icon in its own element or the two around it. It judges by the expression's
// words, so it cannot see a name that travels through a sentence or an unrelated variable.

import ts from "typescript";

const FILE_VALUES = new Set([
  "file",
  "fileName",
  "filename",
  "filePath",
  "path",
  "relativePath",
  "scopePath",
  "sourcePath",
  "documentName",
  "safeDisplayName",
  "displayPath",
  "shownPath",
]);
const PATH_HELPERS =
  /^(?:basename|lastPathSegment|pathTail|scopePathBasename|shortPath|sourceTitle)$/u;
// `item.changedPath`, `row.targetPath`; a folder's path says so itself and is no file.
const PATH_PROPERTY = /(?<!root|folder|directory|workspace|repository|project)Path$/iu;
const FILE_HOLDER = /file|doc|attachment|entry|result|source|change|upload/iu;
const HELD_NAMES = new Set(["name", "displayName", "label", "title", "text"]);
const SPLITS_A_PATH = /^(?:splitPath|pathParts)$|\.attachment$/u;

function isHeldName({ expression, name }) {
  if (FILE_VALUES.has(name.text) || PATH_PROPERTY.test(name.text)) return true;
  if (!HELD_NAMES.has(name.text)) return false;
  const holder = expression.getText();
  if (name.text === "text") return FILE_VALUES.has(holder);
  return FILE_HOLDER.test(holder);
}

// `const { dir, name } = splitPath(change.path)`: the name is a file's, whatever it is called.
function takenFromPath(identifier) {
  let scope = identifier.parent;
  while (scope !== undefined && !ts.isFunctionLike(scope)) scope = scope.parent;
  let found = false;
  const visit = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.name.elements.some((element) => element.name.getText() === identifier.text) &&
      node.initializer !== undefined
    ) {
      const source = ts.isCallExpression(node.initializer)
        ? node.initializer.expression
        : node.initializer;
      found ||= SPLITS_A_PATH.test(source.getText());
    }
    ts.forEachChild(node, visit);
  };
  if (scope !== undefined) visit(scope);
  return found;
}

// What a binary expression can put on the screen: not a condition, not a comparison.
function shownSides({ left, operatorToken, right }) {
  if (operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return [right];
  const joins = [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken];
  joins.push(ts.SyntaxKind.PlusToken);
  return joins.includes(operatorToken.kind) ? [left, right] : [];
}

function branches(node) {
  if (ts.isConditionalExpression(node)) return [node.whenTrue, node.whenFalse];
  if (ts.isBinaryExpression(node)) return shownSides(node);
  if (ts.isTemplateExpression(node)) return node.templateSpans.map((span) => span.expression);
  if (ts.isParenthesizedExpression(node)) return [node.expression];
  return [];
}

function namesAFile(node) {
  if (ts.isIdentifier(node)) {
    return FILE_VALUES.has(node.text) || (node.text === "name" && takenFromPath(node));
  }
  if (ts.isPropertyAccessExpression(node)) return isHeldName(node);
  if (ts.isCallExpression(node)) return PATH_HELPERS.test(node.expression.getText());
  return branches(node).some(namesAFile);
}

const tagOf = (node) =>
  ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)
    ? node.tagName.getText()
    : undefined;

function contains(node, tags) {
  return tags.has(tagOf(node)) || ts.forEachChild(node, (child) => contains(child, tags)) === true;
}

// A list row or table row, and `FileOfFolder`, name their own file, from their children or from a
// prop. Their icon is theirs.
const OWN_ROWS = /^(?:li|tr|FileOfFolder)$/u;

function lends(node, tags) {
  const opening = ts.isJsxElement(node) ? node.openingElement : node;
  if (OWN_ROWS.test(tagOf(opening) ?? "")) return false;
  return tags.has(tagOf(node)) || ts.forEachChild(node, (child) => lends(child, tags)) === true;
}

// The shared icon, and a file's own small wrappers around it (`SourceIcon`, `ScopeFileIcon`).
function iconTags(source) {
  const tags = new Set(["FileTypeIcon", "FileOfFolder"]);
  const shared = new Set(["FileTypeIcon"]);
  for (const statement of source.statements) {
    if (!ts.isFunctionDeclaration(statement) || statement.name === undefined) continue;
    const name = statement.name.text;
    if (name.endsWith("Icon") && contains(statement, shared)) tags.add(name);
  }
  return tags;
}

const isChild = (node) =>
  ts.isJsxExpression(node) &&
  node.expression !== undefined &&
  (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent));

const namesOne = (node) =>
  (isChild(node) && namesAFile(node.expression)) || ts.forEachChild(node, namesOne) === true;

// A branch beside the name that names a file of its own keeps its icon to itself: the icon of one
// row never excuses the next.
function sharesIcon(element, own, tags) {
  return element.children.some((child) => child !== own && !namesOne(child) && lends(child, tags));
}

function isMarked(expression, tags) {
  let own = expression;
  let element = expression.parent;
  for (let level = 0; level < 3; level += 1) {
    if (!ts.isJsxElement(element) && !ts.isJsxFragment(element)) return false;
    if (sharesIcon(element, own, tags)) return true;
    own = element;
    element = element.parent;
  }
  return false;
}

function attributeValue(opening, name) {
  const attribute = opening.attributes.properties.find(
    (property) => ts.isJsxAttribute(property) && property.name.getText() === name,
  );
  return attribute?.initializer !== undefined && ts.isJsxExpression(attribute.initializer)
    ? attribute.initializer.expression
    : undefined;
}

// A dialog about one file takes its name and its icon as props (`title`, `icon`).
function headedWithout(node, tags) {
  if (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) return undefined;
  const title = attributeValue(node, "title");
  const icon = attributeValue(node, "icon");
  if (title === undefined || icon === undefined || !namesAFile(title)) return undefined;
  return contains(icon, tags) ? undefined : title;
}

/** The places in a `.tsx` text that name a file without its icon, as `{ line, expression }`. */
export function unmarkedFileNames(path, text) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const tags = iconTags(source);
  const found = [];
  const add = (node, expression) => {
    found.push({
      line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
      expression: expression.getText().replaceAll(/\s+/gu, " "),
    });
  };
  const visit = (node) => {
    if (isChild(node) && namesAFile(node.expression) && !isMarked(node, tags)) {
      add(node, node.expression);
    }
    const heading = headedWithout(node, tags);
    if (heading !== undefined) add(node, heading);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}
