// The sources a shipped help screenshot depends on (Issue #4652).
//
// A guide shows a real screenshot of one window, so the screenshot is current only while every source
// that window renders from is unchanged. Those sources are not listed by hand: they are the import
// graph that starts at the window's own component, so a new child component is covered the moment it
// is imported. The producer stores one digest per source, and the gate measures them again.
//
// Three inputs are narrowed on purpose:
//   - the shared message catalogs. Nearly every UI change adds a message somewhere, so a window
//     depends only on the messages its own sources name, per locale;
//   - the shell around the windows. A screenshot shows one window, never the header or the rails;
//   - the guides. Every window's help button can open them, but a guide is a window of its own that no
//     screenshot shows, so editing a guide's text leaves the screenshots current.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";

import { PRODUCT_TOKEN_OUTPUT } from "../../packages/keiko-ui/design-tokens.mjs";
import { compareStrings } from "./compare-strings.mjs";

const UI_SOURCE_ROOT = "packages/keiko-ui/src";
const DESKTOP = `${UI_SOURCE_ROOT}/app/components/desktop`;
const EDITOR_PACKAGE = "@oscharko-dev/keiko-editor";
const EDITOR_PACKAGE_ENTRY = "packages/keiko-editor/src/index.ts";

/** The window body each guide explains. The frame and the global styles below belong to all of them. */
export const HELP_WINDOW_ENTRIES = Object.freeze({
  chat: [`${DESKTOP}/ChatWindow.tsx`],
  files: [
    `${DESKTOP}/widgets/cards/FilesWidget.tsx`,
    `${DESKTOP}/widgets/cards/MultiRootFilesWidget.tsx`,
  ],
  chatHistory: [`${DESKTOP}/widgets/panels/ChatHistoryPanel.tsx`],
  codingHistory: [`${DESKTOP}/widgets/coding-workbench/CodingHistoryPanel.tsx`],
  memoria: [`${UI_SOURCE_ROOT}/app/memoriaviva/components/MemoriaVivaWindow.tsx`],
  quality: [`${DESKTOP}/widgets/quality-intelligence/QiHubWindowHost.tsx`],
  promptEnhancer: [`${DESKTOP}/widgets/panels/PromptEnhancerPanel.tsx`],
  coding: [`${DESKTOP}/widgets/coding-workbench/CodingWorkbenchWindowHost.tsx`],
  governedGit: [`${DESKTOP}/widgets/cards/git-client/GitClientWindow.tsx`],
  editor: [
    `${DESKTOP}/widgets/cards/EditorWidget.tsx`,
    `${DESKTOP}/widgets/MultiRootEditorHost.tsx`,
  ],
  localKnowledge: [`${UI_SOURCE_ROOT}/app/local-knowledge/connector-graph.tsx`],
  figma: [`${DESKTOP}/widgets/figma/FigmaSnapshotWindow.tsx`],
  settings: [`${DESKTOP}/widgets/panels/SettingsPanel.tsx`],
});

const HELP_FRAME_ENTRIES = Object.freeze([
  `${UI_SOURCE_ROOT}/app/globals.css`,
  `${DESKTOP}/windows/WindowFrame.tsx`,
]);

/** The guide the help button opens: never on a screenshot (see the header). */
export const HELP_GUIDE_SOURCES = Object.freeze([
  `${DESKTOP}/help/HelpWindow.tsx`,
  `${DESKTOP}/help/helpContent.ts`,
]);

const TOKEN_COMPILER = "packages/keiko-ui/design-tokens.mjs";
const TOKEN_BINDINGS = "design-system/product-token-bindings.json";

const PRODUCER = "tests/e2e/help-screenshots";
/** The producer: what it seeds and stages is on the image as much as the window itself. */
const HARNESS_ENTRIES = Object.freeze([
  `${PRODUCER}/playwright.config.ts`,
  `${PRODUCER}/help-screenshots.producer.ts`,
]);
const HARNESS_FILES = Object.freeze([
  `${PRODUCER}/keiko.help.config.json`,
  "tests/e2e/support/model-mock-server.mjs",
]);

/** The shared catalogs, reduced to the messages a window names (see the header). */
const MESSAGE_CATALOGS = Object.freeze({
  en: [
    `${UI_SOURCE_ROOT}/lib/i18n-messages.en.ts`,
    `${UI_SOURCE_ROOT}/lib/i18n-messages.optional.en.ts`,
  ],
  de: [
    `${UI_SOURCE_ROOT}/lib/i18n-messages.de.ts`,
    `${UI_SOURCE_ROOT}/lib/i18n-messages.optional.de.ts`,
  ],
});
const CATALOG_PATHS = new Set(Object.values(MESSAGE_CATALOGS).flat());

const RESOLUTION_SUFFIXES = ["", ".ts", ".tsx", "/index.ts", "/index.tsx"];
const SCRIPT_FILE = /\.tsx?$/u;

export function sha256(content) {
  return createHash("sha256").update(content).digest("hex");
}

// A checkout with CRLF line endings holds the same source, so it must measure the same digest.
function readSource(repoRoot, path) {
  return readFileSync(join(repoRoot, path), "utf8").replaceAll("\r\n", "\n");
}

function measureFiles(repoRoot, paths) {
  return Object.fromEntries(
    [...paths].sort(compareStrings).map((path) => [path, sha256(readSource(repoRoot, path))]),
  );
}

function existingFile(repoRoot, candidate) {
  const absolute = join(repoRoot, candidate);
  return existsSync(absolute) && statSync(absolute).isFile();
}

function unresolved(importer, specifier) {
  return new Error(`Help screenshots: ${importer} imports ${specifier}, which does not resolve.`);
}

function resolveBase(importer, specifier) {
  if (specifier === EDITOR_PACKAGE) return EDITOR_PACKAGE_ENTRY;
  if (specifier.startsWith("@/")) return `${UI_SOURCE_ROOT}/${specifier.slice(2)}`;
  if (!specifier.startsWith(".")) return null;
  return relative(".", resolve(dirname(importer), specifier)).replaceAll("\\", "/");
}

// The product tokens are compiled, not checked in: their inputs are the compiler, the bindings and the
// canonical stylesheets those bindings take values from.
function tokenSources(repoRoot) {
  const { rules } = JSON.parse(readSource(repoRoot, TOKEN_BINDINGS));
  const bound = rules.flatMap(({ declarations }) => declarations.map(({ source }) => source));
  const stylesheets = new Set(bound.filter((source) => source !== undefined));
  if (stylesheets.size === 0) throw new Error("Help screenshots: no design token source is bound.");
  return [TOKEN_COMPILER, TOKEN_BINDINGS, ...stylesheets];
}

// Packages other than the editor render nothing; their data reaches a window through the fixture.
function resolveImport(repoRoot, importer, specifier) {
  const base = resolveBase(importer, specifier);
  if (base === null) return [];
  if (base === PRODUCT_TOKEN_OUTPUT) return tokenSources(repoRoot);
  // The editor package writes NodeNext specifiers: "./x.js" names the source file "./x.ts".
  const stems = base.endsWith(".js") ? [base, base.slice(0, -".js".length)] : [base];
  for (const stem of stems) {
    const suffix = RESOLUTION_SUFFIXES.find((entry) => existingFile(repoRoot, `${stem}${entry}`));
    if (suffix !== undefined) return [`${stem}${suffix}`];
  }
  throw unresolved(importer, specifier);
}

function moduleSpecifier(node) {
  if (ts.isImportDeclaration(node)) {
    const typeOnly = node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword;
    return typeOnly ? null : node.moduleSpecifier;
  }
  if (ts.isExportDeclaration(node)) return node.isTypeOnly ? null : (node.moduleSpecifier ?? null);
  const dynamicImport =
    ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword;
  return dynamicImport ? (node.arguments[0] ?? null) : null;
}

/** Everything one script says that this module needs: its imports and the texts it could look up. */
function readScript(path, source) {
  const kind = path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, false, kind);
  const facts = { imports: [], literals: new Set(), prefixes: new Set() };
  const visit = (node) => {
    const specifier = moduleSpecifier(node);
    if (specifier !== null && ts.isStringLiteralLike(specifier)) facts.imports.push(specifier.text);
    if (ts.isStringLiteralLike(node)) facts.literals.add(node.text);
    // `t(`git.state.${state}`)` names every message below "git.state.".
    if (ts.isTemplateHead(node) && node.text.includes(".")) facts.prefixes.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return facts;
}

function readStylesheet(source) {
  const imports = [...source.matchAll(/@import\s+"([^"]+)"/gu)].map((match) => match[1]);
  return { imports, literals: new Set(), prefixes: new Set() };
}

/**
 * Parsing is nearly the whole cost of a measurement, and its result depends on the path and the
 * content alone. A process that measures more than once (the producer, the gate's own suite) parses
 * only what changed in between; the content is still read and compared every time.
 */
export function memoizeByContent(parse) {
  const parsed = new Map();
  return (path, source) => {
    const key = `${path}\0${sha256(source)}`;
    const known = parsed.get(key);
    if (known !== undefined) return known;
    const result = parse(path, source);
    parsed.set(key, result);
    return result;
  };
}

const scriptFacts = memoizeByContent(readScript);

function readFacts(repoRoot, path) {
  if (SCRIPT_FILE.test(path)) return scriptFacts(path, readSource(repoRoot, path));
  if (path.endsWith(".css")) return readStylesheet(readSource(repoRoot, path));
  return { imports: [], literals: new Set(), prefixes: new Set() };
}

/** A per-run cache: the windows share most of their sources, and each is parsed once. */
function createSourceGraph(repoRoot) {
  const cache = new Map();
  const factsOf = (path) => {
    const known = cache.get(path);
    if (known !== undefined) return known;
    const facts = readFacts(repoRoot, path);
    const targets = facts.imports.flatMap((entry) => resolveImport(repoRoot, path, entry));
    const entry = { ...facts, targets };
    cache.set(path, entry);
    return entry;
  };
  return {
    closure(entries) {
      const seen = new Set();
      const pending = [...entries];
      while (pending.length > 0) {
        const path = pending.pop();
        if (seen.has(path) || CATALOG_PATHS.has(path) || HELP_GUIDE_SOURCES.includes(path))
          continue;
        if (!existingFile(repoRoot, path)) throw new Error(`Help screenshots: ${path} is missing.`);
        seen.add(path);
        pending.push(...factsOf(path).targets);
      }
      return [...seen].sort(compareStrings);
    },
    factsOf,
  };
}

function readCatalog(path, source) {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  const entries = [];
  const visit = (node) => {
    if (ts.isPropertyAssignment(node) && ts.isStringLiteralLike(node.name)) {
      entries.push([node.name.text, node.initializer.getText(file)]);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  if (entries.length === 0) throw new Error(`Help screenshots: ${path} holds no messages.`);
  return entries;
}

const catalogEntries = memoizeByContent(readCatalog);

function loadCatalogs(repoRoot) {
  return Object.entries(MESSAGE_CATALOGS).map(([locale, paths]) => [
    locale,
    paths.flatMap((path) => catalogEntries(path, readSource(repoRoot, path))),
  ]);
}

function messageDigests(catalogs, facts) {
  const literals = new Set(facts.flatMap((entry) => [...entry.literals]));
  const prefixes = [...new Set(facts.flatMap((entry) => [...entry.prefixes]))];
  const named = ([key]) => literals.has(key) || prefixes.some((prefix) => key.startsWith(prefix));
  return Object.fromEntries(
    catalogs.map(([locale, entries]) => [locale, sha256(JSON.stringify(entries.filter(named)))]),
  );
}

function windowDigest(sources, files) {
  return sha256(JSON.stringify(sources.map((path) => [path, files[path]])));
}

/**
 * Measures every input of every help screenshot: one digest per source file, and per window one
 * digest over the files it renders from plus the digest of the messages those files name.
 */
export function measureHelpScreenshotSources(repoRoot) {
  const graph = createSourceGraph(repoRoot);
  const catalogs = loadCatalogs(repoRoot);
  const closures = Object.entries(HELP_WINDOW_ENTRIES).map(([topic, entries]) => [
    topic,
    graph.closure([...entries, ...HELP_FRAME_ENTRIES]),
  ]);
  const files = measureFiles(repoRoot, new Set(closures.flatMap(([, paths]) => paths)));
  const windows = closures.map(([topic, paths]) => [
    topic,
    {
      sourceCount: paths.length,
      sourcesSha256: windowDigest(paths, files),
      messagesSha256: messageDigests(catalogs, paths.map(graph.factsOf)),
    },
  ]);
  return {
    windows: Object.fromEntries(windows),
    windowSources: Object.fromEntries(closures),
    sources: files,
    harness: measureFiles(repoRoot, [...graph.closure(HARNESS_ENTRIES), ...HARNESS_FILES]),
  };
}
