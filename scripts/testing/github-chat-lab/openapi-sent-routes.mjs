import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { URL, fileURLToPath } from "node:url";
import ts from "typescript";

// Which REST routes the GitHub provider code can send, read from its source instead of a hand list.
// Every string, template and concatenation that names a repository route (`actions/runs/${id}`,
// "issues/" + number, ...) becomes a path shape; the shape is matched to the inventory's paths.
// A shape that names an inventory path no registered Keiko route covers is a route Keiko sends but
// grades as not executable, so Chat would call it unsupported (#4659).
const PROVIDER = new URL(
  "../../../packages/keiko-connectors/src/github-provider/",
  import.meta.url,
);
const SHAPE = /^[A-Za-z0-9_{}.\-/]+$/u;
const PARAMETER = "{}";

export async function providerSources() {
  const directory = fileURLToPath(PROVIDER);
  const names = (await readdir(directory)).filter(
    (name) => name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".generated.ts"),
  );
  return Promise.all(
    names.sort().map(async (name) => ({
      name,
      text: await readFile(join(directory, name), "utf8"),
    })),
  );
}

function shapeOf(node) {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node))
    return node.templateSpans.reduce(
      (text, span) => text + PARAMETER + span.literal.text,
      node.head.text,
    );
  if (ts.isParenthesizedExpression(node)) return shapeOf(node.expression);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)
    return shapeOf(node.left) + shapeOf(node.right);
  return PARAMETER;
}

function isLiteralBearing(node) {
  return (
    ts.isStringLiteralLike(node) ||
    ts.isTemplateExpression(node) ||
    (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)
  );
}

function maximalShapes(source) {
  const file = ts.createSourceFile(source.name, source.text, ts.ScriptTarget.Latest, true);
  const shapes = [];
  const visit = (node) => {
    if (isLiteralBearing(node)) {
      shapes.push(shapeOf(node));
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return shapes;
}

function segmentsOf(shape) {
  const trimmed = shape.replace(/^\/repositories\/\{\}\//u, "").replace(/^\{\}\//u, "");
  if (!SHAPE.test(trimmed) || trimmed.startsWith("/") || trimmed.endsWith("/")) return undefined;
  const segments = trimmed.split("/");
  return segments.length >= 2 && !segments.includes("") ? segments : undefined;
}

function pathSegments(identity) {
  const path = identity
    .slice(identity.indexOf(" ") + 1)
    .replace(/^\/repos\/\{owner\}\/\{repo\}\//u, "");
  return path.startsWith("/") ? undefined : path.split("/");
}

function segmentFits(shape, route) {
  if (shape.includes(PARAMETER)) return route.startsWith("{") || route.includes(PARAMETER);
  return shape === route;
}

function matches(shape, route) {
  return (
    shape.length === route.length &&
    shape.every((segment, at) => segmentFits(segment, route[at] ?? ""))
  );
}

// Inventory identities (every method) whose repository-relative path a sent shape names.
export function sentIdentities(sources, operationIdentities) {
  const known = operationIdentities.flatMap((identity) => {
    const segments = pathSegments(identity);
    return segments === undefined ? [] : [{ identity, segments }];
  });
  const sent = new Map();
  for (const source of sources)
    for (const raw of maximalShapes(source)) {
      const shape = segmentsOf(raw);
      if (shape === undefined) continue;
      const hits = known.filter(({ segments }) => matches(shape, segments));
      if (hits.length > 0)
        sent.set(
          shape.join("/"),
          hits.map(({ identity }) => identity),
        );
    }
  return sent;
}

// Fails for any path the provider sends that has no registered, executable Keiko route.
export function uncoveredSentRoutes(sources, operationIdentities, registered) {
  const uncovered = [];
  for (const [shape, identities] of sentIdentities(sources, operationIdentities))
    if (!identities.some((identity) => registered.has(identity))) uncovered.push(shape);
  return uncovered.sort();
}
