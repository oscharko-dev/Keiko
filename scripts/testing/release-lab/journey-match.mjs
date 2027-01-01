// All-round release lab (#4857): the one rule that ties a journey catalogue case to a test. The
// catalogue names a test by its full title exactly as written in the spec source; a title with
// `${…}` placeholders (a parameterised test) names every concrete title that fills them. The static
// catalogue test and the lab report both use these functions, so a reference the static test
// accepts is the reference the report counts.

import ts from "typescript";

function parse(source) {
  return ts.createSourceFile("spec.ts", source, ts.ScriptTarget.Latest);
}

// Keep the raw spelling for catalogue lookup. The parser supplies cooked text for the report
// and finds the end of each substitution even inside nested objects, strings and templates.
function titleParts(node) {
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (!ts.isTemplateExpression(node)) return [];
  return [node.head.text, ...node.templateSpans.map((span) => span.literal.text)];
}

function hasAnchor(parts) {
  return parts.some((part) => part.trim().length > 0);
}

/** Every active test title in a spec source, excluding modifiers, comments and member calls. */
export function sourceTestTitles(source) {
  const file = parse(source);
  const titles = [];
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "test"
    ) {
      const [title] = node.arguments;
      if (title && hasAnchor(titleParts(title))) {
        const raw = title.getText(file).slice(1, -1);
        if (hasAnchor(catalogueParts(raw))) titles.push(raw);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return titles;
}

function catalogueParts(sourceTitle) {
  if (!sourceTitle.includes("${") && !sourceTitle.includes("\\")) return [sourceTitle];
  // The catalogue omits the original delimiter. A quoted string may contain bare backticks.
  for (const quote of ["`", '"', "'"]) {
    const file = parse(quote + sourceTitle + quote);
    const [statement] = file.statements;
    if (file.parseDiagnostics.length || file.statements.length !== 1) continue;
    if (ts.isExpressionStatement(statement)) return titleParts(statement.expression);
  }
  return [];
}

/** Each placeholder consumes at least one character. Match left to right without backtracking. */
export function namesConcreteTitle(sourceTitle, concreteTitle) {
  const parts = catalogueParts(sourceTitle);
  if (!hasAnchor(parts)) return false;
  if (parts.length === 1) return parts[0] === concreteTitle;
  if (!concreteTitle.startsWith(parts[0]) || !concreteTitle.endsWith(parts.at(-1))) return false;
  let end = parts[0].length;
  for (const part of parts.slice(1, -1)) {
    const width = concreteTitle.codePointAt(end) > 0xffff ? 2 : 1;
    const start = concreteTitle.indexOf(part, end + width);
    if (start <= end) return false;
    end = start + part.length;
  }
  return end < concreteTitle.length - parts.at(-1).length;
}
