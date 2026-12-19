// All-round release lab (#4857): the one rule that ties a journey catalogue case to a test. The
// catalogue names a test by its full title exactly as written in the spec source; a title with
// `${…}` placeholders (a parameterised test) names every concrete title that fills them. The static
// catalogue test and the lab report both use these functions, so a reference the static test
// accepts is the reference the report counts.

import ts from "typescript";

function parse(source) {
  return ts.createSourceFile("journey.ts", source, ts.ScriptTarget.Latest);
}

function templateTextParts(literal) {
  return [literal.head.text, ...literal.templateSpans.map((span) => span.literal.text)];
}

function hasLiteralText(parts) {
  return parts.some((part) => part.trim() !== "");
}

/** Every active `test(` title in a spec source; skipped, fixme, only and commented tests are not. */
export function sourceTestTitles(source) {
  const tree = parse(source);
  const titles = [];
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "test"
    ) {
      const title = node.arguments[0];
      if (title && ts.isStringLiteralLike(title) && title.text.length > 0) {
        titles.push(title.text);
      } else if (
        title &&
        ts.isTemplateExpression(title) &&
        hasLiteralText(templateTextParts(title))
      ) {
        titles.push(title.getText(tree).slice(1, -1));
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return titles;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function templateParts(title) {
  const tree = parse(`\`${title}\``);
  const [statement] = tree.statements;
  if (tree.parseDiagnostics.length || !statement || !ts.isExpressionStatement(statement)) return [];
  const literal = statement.expression;
  if (!ts.isTemplateExpression(literal) || literal.end !== tree.end) return [];
  return templateTextParts(literal);
}

/** Whether a concrete (reported) test title is one the catalogue's source title names. */
export function namesConcreteTitle(sourceTitle, concreteTitle) {
  if (!sourceTitle.includes("${")) return sourceTitle === concreteTitle;
  const parts = templateParts(sourceTitle);
  if (!hasLiteralText(parts)) return false;
  return new RegExp(`^${parts.map(escapeRegExp).join(".+")}$`, "su").test(concreteTitle);
}
