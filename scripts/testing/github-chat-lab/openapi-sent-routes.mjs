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

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

// The methods an expression names as string literals: `"POST"`, or both of `x ? "DELETE" : "POST"`.
function methodLiterals(node) {
  if (ts.isStringLiteralLike(node)) return METHODS.has(node.text) ? [node.text] : [];
  if (ts.isParenthesizedExpression(node)) return methodLiterals(node.expression);
  if (ts.isConditionalExpression(node))
    return [...methodLiterals(node.whenTrue), ...methodLiterals(node.whenFalse)];
  return [];
}

const namedProperty = (object, key) =>
  object.properties.find((entry) => ts.isPropertyAssignment(entry) && entry.name.getText() === key);

// The method one ancestor states for the path it holds: `{ method: "POST", path }`, or a call whose
// first argument names one and whose second is the path (`jsonWrite("PATCH", pull, ...)`).
function methodStatedBy(at, child) {
  if (ts.isObjectLiteralExpression(at)) {
    const method = namedProperty(at, "method");
    return method !== undefined && namedProperty(at, "path") === child
      ? methodLiterals(method.initializer)
      : [];
  }
  if (!ts.isCallExpression(at) || at.arguments[1] !== child) return [];
  return methodLiterals(at.arguments[0] ?? at);
}

// The HTTP methods the code around a path states. Undefined when the path is built elsewhere
// (a variable, a helper); such a shape is checked against every method, as before.
function methodsAround(node) {
  let child = node;
  for (let at = node.parent; at !== undefined && !ts.isStatement(at); at = at.parent) {
    const found = methodStatedBy(at, child);
    if (found.length > 0) return found;
    child = at;
  }
  return undefined;
}

function maximalShapes(source) {
  const file = ts.createSourceFile(source.name, source.text, ts.ScriptTarget.Latest, true);
  const shapes = [];
  const visit = (node) => {
    if (isLiteralBearing(node)) {
      shapes.push({ shape: shapeOf(node), methods: methodsAround(node) });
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
  // A leading variable is the repository root, not a route segment: `${root}/comments` names
  // some sub-route, never the repository's own `comments`.
  if (segments.length === 1 && trimmed !== shape.replace(/^\/repositories\/\{\}\//u, ""))
    return undefined;
  return !segments.includes("") ? segments : undefined;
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

// A shape that names no parameter and is one plain word is only a route where the code states its
// method: elsewhere `"labels"` is as likely a word as a path.
function countsAsRoute(shape, methods) {
  return (
    shape.length > 1 ||
    shape.some((segment) => segment.includes(PARAMETER)) ||
    methods !== undefined
  );
}

// Inventory identities of every path a sent shape names. A shape the code sends with a stated
// method keeps only the identities of that method: a sent DELETE is not covered by a GET route.
export function sentIdentities(sources, operationIdentities) {
  const known = operationIdentities.flatMap((identity) => {
    const segments = pathSegments(identity);
    return segments === undefined ? [] : [{ identity, segments }];
  });
  const sent = new Map();
  for (const source of sources)
    for (const { shape: raw, methods } of maximalShapes(source)) {
      const shape = segmentsOf(raw);
      if (shape === undefined || !countsAsRoute(shape, methods)) continue;
      const hits = known.filter(({ segments }) => matches(shape, segments));
      if (hits.length === 0) continue;
      const named =
        methods === undefined
          ? hits
          : hits.filter(({ identity }) =>
              methods.includes(identity.slice(0, identity.indexOf(" "))),
            );
      const key =
        methods === undefined ? shape.join("/") : `${methods.join("|")} ${shape.join("/")}`;
      sent.set(key, [...(sent.get(key) ?? []), ...named.map(({ identity }) => identity)]);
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
