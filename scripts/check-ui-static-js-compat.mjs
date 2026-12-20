// Release gate for the bundled static UI: the npm package serves these files directly to the
// customer's browser. Parse the emitted JavaScript with Acorn's dynamic-import support, then
// explicitly reject modern syntax such as optional chaining, nullish coalescing, class static
// blocks, or import.meta so it cannot silently ship again. Dynamic import is intentionally allowed:
// all packaged UI browser targets support it, and PDF.js uses it internally for worker/fallback
// loading without weakening the ES2019 baseline for ordinary syntax.

import { parse } from "acorn";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { isMainModule } from "./lib/is-main-module.mjs";
import {
  rejectUiStaticRootCliOverride,
  rejectUiStaticSymlink,
  resolveUiStaticRoot,
} from "./lib/ui-static-root-boundary.mjs";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const DEFAULT_STATIC_ROOT = join(repoRoot, "dist", "ui", "static");
const PARSE_ECMASCRIPT_VERSION = 2020;
const COMPATIBILITY_BASELINE = "ES2019-compatible syntax plus dynamic import";
const STATIC_MEDIA_MODULE_WORKER_RE =
  /\/_next\/static\/media\/(?:[^/\r\n]+\.worker\.[A-Za-z0-9_-]+|editorWebWorkerMain\.[A-Za-z0-9_-]+)\.js$/u;
// Keiko's 3D model is a prebuilt module the help orb imports by this one address.
const KEIKO_AVATAR_MODULE = "keiko-avatar/keiko-avatar.min.js";
const SYNTAX_VIOLATION_CHECKS = [
  {
    matches: (node) => node.type === "ChainExpression",
    message: "optional chaining is not allowed",
  },
  {
    matches: (node) => node.type === "LogicalExpression" && node.operator === "??",
    message: "nullish coalescing is not allowed",
  },
  {
    matches: (node) => node.type === "AssignmentExpression" && node.operator === "??=",
    message: "nullish assignment is not allowed",
  },
  {
    matches: (node) =>
      node.type === "MetaProperty" &&
      node.meta?.name === "import" &&
      node.property?.name === "meta",
    message: "import.meta is not allowed",
  },
];

async function collectJavaScriptFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    rejectUiStaticSymlink(entry);
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectJavaScriptFiles(full))); // NOSONAR javascript:S9382 -- the order of the reported files stays the directory's
      continue;
    }
    if (entry.name.endsWith(".js")) {
      files.push(full);
    }
  }
  return files;
}

function nodeLocation(node) {
  if (node?.loc?.start === undefined) return "";
  const { line, column } = node.loc.start;
  return `:${String(line)}:${String(column + 1)}`;
}

function isAstNode(value) {
  return value !== null && typeof value === "object" && typeof value.type === "string";
}

function* childAstNodes(node) {
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      yield* value.filter(isAstNode);
      continue;
    }
    if (isAstNode(value)) yield value;
  }
}

function describeSyntaxViolation(node) {
  const check = SYNTAX_VIOLATION_CHECKS.find((candidate) => candidate.matches(node));
  return check === undefined ? undefined : `${nodeLocation(node)} ${check.message}`;
}

function collectSyntaxViolations(node, violations) {
  if (!isAstNode(node)) return;

  const violation = describeSyntaxViolation(node);
  if (violation !== undefined) violations.push(violation);

  for (const child of childAstNodes(node)) {
    collectSyntaxViolations(child, violations);
  }
}

function normalizedPath(value) {
  return value.split(sep).join("/");
}

function sourceTypeForStaticFile(file, staticRoot) {
  const isModule =
    STATIC_MEDIA_MODULE_WORKER_RE.test(normalizedPath(file)) ||
    normalizedPath(relative(staticRoot, file)) === KEIKO_AVATAR_MODULE;
  return isModule ? "module" : "script";
}

function parseJavaScript(source, sourceType) {
  const ast = parse(source, {
    ecmaVersion: PARSE_ECMASCRIPT_VERSION,
    sourceType,
    allowHashBang: true,
    locations: true,
  });
  const violations = [];
  collectSyntaxViolations(ast, violations);
  if (violations.length > 0) {
    throw new Error(`disallowed syntax detected:\n${violations.join("\n")}`);
  }
}

export async function checkUiStaticJavaScriptCompatibility(staticRoot = DEFAULT_STATIC_ROOT) {
  const trustedStaticRoot = await resolveUiStaticRoot(repoRoot, staticRoot);
  const files = await collectJavaScriptFiles(trustedStaticRoot);
  const failures = [];
  for (const file of files) {
    const source = await readFile(file, "utf8"); // NOSONAR javascript:S9382 -- one source and its syntax tree in memory at a time
    try {
      parseJavaScript(source, sourceTypeForStaticFile(file, trustedStaticRoot));
    } catch (error) {
      const location =
        error && typeof error === "object" && "loc" in error && error.loc
          ? `:${String(error.loc.line)}:${String(error.loc.column + 1)}`
          : "";
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`${relative(repoRoot, file)}${location} ${message}`);
    }
  }

  if (failures.length > 0) {
    throw new Error(
      [
        `UI static JavaScript compatibility check failed: ${String(
          failures.length,
        )} file(s) are not ${COMPATIBILITY_BASELINE}.`,
        ...failures.slice(0, 20),
      ].join("\n"),
    );
  }

  console.log(
    `UI static JavaScript compatibility: PASS — ${String(
      files.length,
    )} file(s) use ${COMPATIBILITY_BASELINE}`,
  );
}

export async function runUiStaticJavaScriptCompatibilityCli(
  args,
  operation = checkUiStaticJavaScriptCompatibility,
) {
  rejectUiStaticRootCliOverride(args[0]);
  await operation();
}

if (isMainModule(import.meta.url)) {
  await runUiStaticJavaScriptCompatibilityCli(process.argv.slice(2));
}
