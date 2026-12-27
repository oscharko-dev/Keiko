/* eslint-disable complexity, max-lines-per-function -- Polyglot regex indexing is intentionally consolidated here so resolver/scanner heuristics stay auditable in one place. */
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, normalize, posix } from "node:path";
import type * as ts from "typescript";
import type {
  EvidenceAtom,
  EvidenceEdge,
  EvidenceEdgeEndpoint,
  EvidenceEdgeKind,
  LineRange,
  RetrievalQuery,
} from "@oscharko-dev/keiko-contracts/connected-context";
import { compareEvidencePosition } from "@oscharko-dev/keiko-contracts/runtime/comparators";
import { readWorkspaceFile, readWorkspaceFilePrefixForEvidence } from "./discovery.js";
import { FileTooLargeError } from "./errors.js";
import { findImportPathSuffix } from "./importPathSuffix.js";
import type { WorkspaceFs } from "./fs.js";
import { resolveWithinWorkspace } from "./paths.js";
import {
  buildAtom,
  gatherCandidatesWithControl,
  limitCandidateSetForStructuralBuild,
  type CandidateSet,
} from "./repoSearchScan.js";
import { expandedQueryTerms } from "./repoSearchQueryTerms.js";
import type { SearchLimits, SearchScope } from "./repoSearch.js";
import { assertContainedRealPath } from "./realpath.js";
import {
  createStructuralExecutionControl,
  structuralExecutionStopped,
  type StructuralExecutionControl,
} from "./structuralExecution.js";

const require = createRequire(import.meta.url);
let cachedTypeScript: typeof ts | undefined;

function isTypeScriptCompiler(value: unknown): value is typeof ts {
  return (
    typeof value === "object" &&
    value !== null &&
    "createSourceFile" in value &&
    "ScriptKind" in value
  );
}

function typeScriptCompiler(): typeof ts {
  if (cachedTypeScript !== undefined) return cachedTypeScript;

  const loaded: unknown = require("typescript");
  if (!isTypeScriptCompiler(loaded)) {
    throw new TypeError("The TypeScript compiler module has an invalid runtime shape");
  }

  cachedTypeScript = loaded;
  return loaded;
}

export type CodeLanguage =
  | "typescript"
  | "javascript"
  | "java"
  | "kotlin"
  | "scala"
  | "groovy"
  | "go"
  | "rust"
  | "python"
  | "csharp"
  | "fsharp"
  | "vb"
  | "cpp"
  | "swift"
  | "ruby"
  | "php"
  | "protobuf"
  | "graphql"
  | "openapi";

export type CodeSymbolKind =
  | "function"
  | "method"
  | "class"
  | "interface"
  | "type"
  | "enum"
  | "record"
  | "struct"
  | "trait"
  | "constant"
  | "module";

export type CodeParserKind = "typescript-compiler-ast" | "polyglot-regex";

export interface CodeParserCoverage {
  readonly parser: CodeParserKind;
  readonly filesIndexed: number;
}

export interface CodeImportEdge {
  readonly kind: "import" | "export";
  readonly importerPath: string;
  readonly importerLine: number;
  readonly specifier: string;
  readonly targetPath?: string | undefined;
  readonly confidence: "resolved" | "heuristic";
  readonly language: CodeLanguage;
  readonly parser: CodeParserKind;
}

export interface CodeSymbol {
  readonly name: string;
  readonly kind: CodeSymbolKind;
  readonly scopePath: string;
  readonly language: CodeLanguage;
  readonly lineRange: LineRange;
  readonly declarationSpan?: CodeCallEdge["callerSpan"];
  readonly topLevelExport?: true | undefined;
  readonly fields: readonly string[];
  readonly parser: CodeParserKind;
}

export interface CodeCallEdge {
  readonly callerPath: string;
  readonly callerLine: number;
  readonly calleeName: string;
  readonly targetName: string;
  readonly targetPath: string;
  readonly targetLineRange: LineRange;
  readonly confidence: "resolved" | "heuristic";
  readonly resultUsage?: "returned" | undefined;
  readonly awaited?: true | undefined;
  readonly binding?: "lexical" | undefined;
  readonly targetDeclarationSpan?: CodeSymbol["declarationSpan"];
  readonly callerDefinition?:
    Pick<CodeSymbol, "name" | "lineRange" | "declarationSpan"> | undefined;
  readonly callerSpan?:
    | {
        readonly startColumn: number;
        readonly endLine: number;
        readonly endColumn: number;
      }
    | undefined;
  readonly parser: CodeParserKind;
}

export interface CodeReferenceEdge {
  readonly referencerPath: string;
  readonly referenceLineRange: LineRange;
  readonly referenceName: string;
  readonly targetName: string;
  readonly targetPath: string;
  readonly targetLineRange: LineRange;
  readonly confidence: "resolved" | "heuristic";
  readonly binding?: "lexical" | undefined;
  readonly referenceSpan?: CodeCallEdge["callerSpan"];
  readonly referencerDefinition?: CodeCallEdge["callerDefinition"];
  readonly targetDeclarationSpan?: CodeSymbol["declarationSpan"];
  readonly parser: CodeParserKind;
}

export interface ApiEndpoint {
  readonly role: "server" | "client";
  readonly method: string;
  readonly path: string;
  readonly scopePath: string;
  readonly lineRange: LineRange;
  readonly language: CodeLanguage;
  readonly parser: CodeParserKind;
}

export interface ApiContractEdge {
  readonly client: ApiEndpoint;
  readonly server: ApiEndpoint;
  readonly confidence: "resolved" | "heuristic";
}

export interface DtoContractEdge {
  readonly source: CodeSymbol;
  readonly target: CodeSymbol;
  readonly sharedFields: readonly string[];
  readonly confidence: "resolved" | "heuristic";
}

export type PackageDependencyKind =
  "dependencies" | "devDependencies" | "peerDependencies" | "optionalDependencies";

export interface PackageDependencyEdge {
  readonly sourcePackage: string;
  readonly sourcePath: string;
  readonly targetPackage: string;
  readonly targetPath: string;
  readonly dependencyKind: PackageDependencyKind;
  readonly confidence: "resolved" | "heuristic";
}

export interface CodeIntelligenceIndex {
  readonly imports: readonly CodeImportEdge[];
  readonly symbols: readonly CodeSymbol[];
  readonly calls: readonly CodeCallEdge[];
  readonly references: readonly CodeReferenceEdge[];
  readonly endpoints: readonly ApiEndpoint[];
  readonly apiContracts: readonly ApiContractEdge[];
  readonly dtoContracts: readonly DtoContractEdge[];
  readonly packageDependencies: readonly PackageDependencyEdge[];
  readonly filesIndexed: number;
  readonly filesSkipped: number;
  readonly filesPartiallyIndexed: number;
  readonly candidateLimitReached?: boolean | undefined;
  /** True when the parsed source budget (#4456), not the file ceiling, ended the source list. */
  readonly parsedSourceBudgetReached?: boolean | undefined;
  readonly parserCoverage: readonly CodeParserCoverage[];
}

interface SourceFile {
  readonly scopePath: string;
  readonly text: string;
  readonly language: CodeLanguage;
  readonly partial: boolean;
  readonly parser: CodeParserKind;
  readonly syntaxTree?: ts.SourceFile | undefined;
}

interface SourceText {
  readonly scopePath: string;
  readonly text: string;
  readonly language: CodeLanguage;
  readonly partial: boolean;
}

interface CodeImportBinding {
  readonly importerPath: string;
  readonly localName: string;
  readonly importedName: string;
  readonly targetPath: string;
  readonly lexicalTarget?: CodeSymbol | undefined;
}

interface TypescriptReExportBinding {
  readonly exporterPath: string;
  readonly exportedName?: string | undefined;
  readonly importedName?: string | undefined;
  readonly targetPath?: string | undefined;
  readonly specifier: string;
  readonly typeOnly?: true | undefined;
}

interface TypescriptDefaultExport {
  readonly scopePath: string;
  readonly symbolName: string;
}

interface TypescriptReExportResolverContext {
  readonly reExportsByFile: ReadonlyMap<string, readonly TypescriptReExportBinding[]>;
  readonly defaultExportsByFile: ReadonlyMap<string, readonly string[]>;
  readonly symbolsByFile: ReadonlyMap<string, readonly CodeSymbol[]>;
  readonly moduleExportsByFile: ReadonlyMap<string, ReadonlyMap<string, readonly CodeSymbol[]>>;
  readonly moduleImportsByFile: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

interface ResolvedTypescriptImportTarget {
  readonly targetPath: string;
  readonly importedName: string;
  readonly symbol?: CodeSymbol | undefined;
  readonly blocked?: true | undefined;
}

interface BuildDeps {
  readonly nowMs?: () => number;
  readonly signal?: AbortSignal | undefined;
  readonly disableCache?: boolean | undefined;
  readonly executionControl?: StructuralExecutionControl | undefined;
}

interface InternalBuildDeps extends BuildDeps {
  readonly preferredSourcePaths?: readonly string[] | undefined;
  readonly readSource?: ((scopePath: string, maxBytes: number) => string) | undefined;
  readonly assertSourceAllowed?: ((scopePath: string) => void) | undefined;
}

interface TsPathAlias {
  readonly configDir: string;
  readonly baseUrl?: string | undefined;
  readonly pattern: string;
  readonly targets: readonly string[];
}

interface TsImportResolverConfig {
  readonly aliases: readonly TsPathAlias[];
  readonly baseUrls: readonly string[];
  readonly sourceMappings: readonly TsOutputSourceMapping[];
  readonly packages: readonly WorkspacePackageAlias[];
  readonly goModules: readonly GoModuleAlias[];
  readonly filesSkipped: number;
  readonly truncated: boolean;
}

interface TsOutputSourceMapping {
  readonly configDir: string;
  readonly rootDir: string;
  readonly outDir: string;
}

interface MetadataCollection<T> {
  readonly items: readonly T[];
  readonly filesSkipped: number;
  readonly truncated: boolean;
}

interface WorkspacePackageExport {
  readonly subpath: string;
  readonly targets: readonly string[];
}

interface WorkspacePackageAlias {
  readonly name: string;
  readonly root: string;
  readonly manifestPath: string;
  readonly entryTargets: readonly string[];
  readonly explicitEntryTargets?: readonly string[] | undefined;
  readonly exports: readonly WorkspacePackageExport[];
  readonly dependencies: readonly {
    readonly name: string;
    readonly kind: PackageDependencyKind;
  }[];
}

interface GoModuleAlias {
  readonly modulePath: string;
  readonly root: string;
}

// The index is cached in process only. It is a reconstructive projection of the workspace — symbol
// and DTO field names, call/reference edges, endpoint paths — so it must never reach an unsealed
// on-disk artifact (issue #2670, AC6). A cold start rebuilds instead.
const INDEX_CACHE_LIMIT = 16;
// Structural indexing benefits from whole declarations/import sections. Keep this bounded, but do
// not inherit the lexical scanner's smaller per-file prefix cap that is tuned for fast grep-style IO.
const CODE_INDEX_MAX_SOURCE_BYTES = 2_097_152;
// #4456: every parsed TypeScript syntax tree stays alive until the last build stage, and one tree
// retains about 20 heap bytes per source byte (measured on this repository). Bound the source text
// one build parses so a very large connected repository yields a truncated index
// (`candidateLimitReached`) instead of exhausting the server heap: 32 MiB keeps the retained trees
// near 650 MB. Each source is charged at most the per-file read cap, in the existing preference
// order, from its discovered size, so the bound is decided before any read.
export const CODE_INDEX_MAX_PARSED_SOURCE_BYTES = 33_554_432;
const GRAPH_NEIGHBOR_DEPTH_LIMIT = 4;
const GRAPH_NEIGHBOR_ATOM_LIMIT = 80;
const GRAPH_NEIGHBOR_SEED_ATOM_LIMIT = 32;
const GRAPH_NEIGHBOR_SCORE_DECAY = 0.92;
const RE_EXPORT_RESOLUTION_DEPTH_LIMIT = 12;
const fsCacheIds = new WeakMap<WorkspaceFs, number>();
const indexCache = new Map<string, CodeIntelligenceIndex>();
let nextFsCacheId = 1;

function cacheIdForFs(fs: WorkspaceFs): number {
  const existing = fsCacheIds.get(fs);
  if (existing !== undefined) {
    return existing;
  }
  const id = nextFsCacheId;
  nextFsCacheId += 1;
  fsCacheIds.set(fs, id);
  return id;
}

const EXTENSION_LANGUAGE: Readonly<Partial<Record<string, CodeLanguage>>> = {
  cjs: "javascript",
  cpp: "cpp",
  cs: "csharp",
  cts: "typescript",
  fs: "fsharp",
  go: "go",
  gql: "graphql",
  graphql: "graphql",
  groovy: "groovy",
  gvy: "groovy",
  java: "java",
  js: "javascript",
  jsx: "javascript",
  kt: "kotlin",
  kts: "kotlin",
  mjs: "javascript",
  mts: "typescript",
  php: "php",
  proto: "protobuf",
  py: "python",
  pyi: "python",
  rb: "ruby",
  rs: "rust",
  scala: "scala",
  sc: "scala",
  swift: "swift",
  ts: "typescript",
  tsx: "typescript",
  vb: "vb",
  vue: "typescript",
  yaml: "openapi",
  yml: "openapi",
};

const SOURCE_EXTENSIONS = new Set(Object.keys(EXTENSION_LANGUAGE));
const JS_EXTENSIONS = ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "vue"];
const PY_EXTENSIONS = ["py", "pyi"];
const IGNORED_CALL_NAMES = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "return",
  "sizeof",
  "typeof",
  "new",
  "super",
  "this",
]);

function queryFingerprint(query: RetrievalQuery): string {
  const canonical = JSON.stringify({ kind: query.kind, text: query.text });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

function extension(scopePath: string): string {
  const base = scopePath.toLowerCase();
  const dot = base.lastIndexOf(".");
  return dot < 0 ? "" : base.slice(dot + 1);
}

function isOpenApiSpecPath(scopePath: string): boolean {
  const lower = scopePath.toLowerCase();
  return /(?:^|\/)(?:openapi|swagger)\.(?:ya?ml|json)$/u.test(lower);
}

function languageForPath(scopePath: string): CodeLanguage | undefined {
  if (isOpenApiSpecPath(scopePath)) {
    return "openapi";
  }
  return EXTENSION_LANGUAGE[extension(scopePath)];
}

function isIndexable(scopePath: string): boolean {
  return isOpenApiSpecPath(scopePath) || SOURCE_EXTENSIONS.has(extension(scopePath));
}

function lineRange(line: number): LineRange {
  return { startLine: line, endLine: line };
}

function supportsTypescriptCompilerAst(scopePath: string, language: CodeLanguage): boolean {
  if (language !== "typescript" && language !== "javascript") {
    return false;
  }
  return extension(scopePath) !== "vue";
}

function parserKindForSource(scopePath: string, language: CodeLanguage): CodeParserKind {
  return supportsTypescriptCompilerAst(scopePath, language)
    ? "typescript-compiler-ast"
    : "polyglot-regex";
}

function scriptKindForPath(scopePath: string): ts.ScriptKind {
  switch (extension(scopePath)) {
    case "jsx":
      return typeScriptCompiler().ScriptKind.JSX;
    case "js":
    case "mjs":
    case "cjs":
      return typeScriptCompiler().ScriptKind.JS;
    case "tsx":
      return typeScriptCompiler().ScriptKind.TSX;
    case "json":
      return typeScriptCompiler().ScriptKind.JSON;
    default:
      return typeScriptCompiler().ScriptKind.TS;
  }
}

function parseTypescriptSource(file: Omit<SourceFile, "parser" | "syntaxTree">): ts.SourceFile {
  return typeScriptCompiler().createSourceFile(
    file.scopePath,
    file.text,
    typeScriptCompiler().ScriptTarget.Latest,
    true,
    scriptKindForPath(file.scopePath),
  );
}

function nodeStartLine(sourceFile: ts.SourceFile, node: ts.Node): number {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

function nodeLineRange(sourceFile: ts.SourceFile, node: ts.Node): LineRange {
  const startLine = nodeStartLine(sourceFile, node);
  const endPosition = Math.max(node.getStart(sourceFile), node.getEnd() - 1);
  const endLine = sourceFile.getLineAndCharacterOfPosition(endPosition).line + 1;
  return { startLine, endLine };
}

function stringLiteralText(node: ts.Node | undefined): string | undefined {
  if (node === undefined) {
    return undefined;
  }
  if (
    typeScriptCompiler().isStringLiteral(node) ||
    typeScriptCompiler().isNoSubstitutionTemplateLiteral(node)
  ) {
    return node.text;
  }
  return undefined;
}

function declarationNameText(
  name: ts.PropertyName | ts.BindingName | undefined,
): string | undefined {
  if (name === undefined) {
    return undefined;
  }
  if (
    typeScriptCompiler().isIdentifier(name) ||
    typeScriptCompiler().isStringLiteral(name) ||
    typeScriptCompiler().isNumericLiteral(name) ||
    typeScriptCompiler().isPrivateIdentifier(name)
  ) {
    return name.text;
  }
  return undefined;
}

function normalizeScopePath(scopePath: string): string {
  return normalize(scopePath).replaceAll("\\", "/");
}

function resolveCandidate(
  pathSet: ReadonlySet<string>,
  base: string,
  extensions: readonly string[],
): string | undefined {
  const normalized = normalizeScopePath(base);
  if (pathSet.has(normalized)) {
    return normalized;
  }
  for (const ext of extensions) {
    const candidate = `${normalized}.${ext}`;
    if (pathSet.has(candidate)) {
      return candidate;
    }
  }
  for (const ext of extensions) {
    const candidate = `${normalized}/index.${ext}`;
    if (pathSet.has(candidate)) {
      return candidate;
    }
    const init = `${normalized}/__init__.${ext}`;
    if (pathSet.has(init)) {
      return init;
    }
  }
  return undefined;
}

function resolveDirectoryCandidate(
  pathSet: ReadonlySet<string>,
  directory: string,
  extensions: readonly string[],
): string | undefined {
  const normalized = normalizeScopePath(directory).replace(/\/$/u, "");
  const prefix = normalized.length === 0 ? "" : `${normalized}/`;
  const matches = [...pathSet].filter((path) => {
    if (!path.startsWith(prefix)) {
      return false;
    }
    const rest = path.slice(prefix.length);
    return !rest.includes("/") && extensions.some((ext) => rest.endsWith(`.${ext}`));
  });
  matches.sort(
    (a, b) => Number(a.endsWith("_test.go")) - Number(b.endsWith("_test.go")) || a.localeCompare(b),
  );
  return matches[0];
}

function tsconfigDir(scopePath: string): string {
  const dir = dirname(scopePath);
  return dir === "." ? "" : normalizeScopePath(dir);
}

function isTsconfigPath(scopePath: string): boolean {
  const base = scopePath.split("/").at(-1)?.toLowerCase() ?? "";
  return /^tsconfig(?:\.[^.]+)?\.json$/u.test(base);
}

function isPackageJsonPath(scopePath: string): boolean {
  return scopePath.split("/").at(-1)?.toLowerCase() === "package.json";
}

function isGoModPath(scopePath: string): boolean {
  return scopePath.split("/").at(-1)?.toLowerCase() === "go.mod";
}

function isImportResolverMetadataPath(scopePath: string): boolean {
  return isTsconfigPath(scopePath) || isPackageJsonPath(scopePath) || isGoModPath(scopePath);
}

interface ResolverMetadataAncestors {
  readonly javascript: ReadonlyMap<string, number>;
  readonly go: ReadonlyMap<string, number>;
}

function addAncestorDistances(distances: Map<string, number>, scopePath: string): void {
  let directory: string | undefined = tsconfigDir(scopePath);
  let distance = 0;
  while (directory !== undefined) {
    const current = distances.get(directory);
    if (current === undefined || distance < current) distances.set(directory, distance);
    directory = directory.length === 0 ? undefined : tsconfigDir(directory);
    distance += 1;
  }
}

function resolverMetadataAncestors(
  sources: readonly { readonly relativePath: string }[],
): ResolverMetadataAncestors {
  const javascript = new Map<string, number>();
  const go = new Map<string, number>();
  for (const source of sources) {
    const language = languageForPath(source.relativePath);
    if (language === "typescript" || language === "javascript") {
      addAncestorDistances(javascript, source.relativePath);
    } else if (language === "go") {
      addAncestorDistances(go, source.relativePath);
    }
  }
  return { javascript, go };
}

function rankResolverMetadata<T extends { readonly relativePath: string }>(
  metadata: readonly T[],
  sources: readonly { readonly relativePath: string }[],
): readonly T[] {
  const ancestors = resolverMetadataAncestors(sources);
  return metadata
    .map((file) => ({
      file,
      distance: (isGoModPath(file.relativePath) ? ancestors.go : ancestors.javascript).get(
        tsconfigDir(file.relativePath),
      ),
    }))
    .filter(({ distance }) => sources.length === 0 || distance !== undefined)
    .sort((left, right) => {
      const leftDistance = left.distance ?? Number.POSITIVE_INFINITY;
      const rightDistance = right.distance ?? Number.POSITIVE_INFINITY;
      if (leftDistance !== rightDistance) return leftDistance - rightDistance;
      return left.file.relativePath < right.file.relativePath
        ? -1
        : Number(left.file.relativePath > right.file.relativePath);
    })
    .map(({ file }) => file);
}

function asStringArray(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function exportTargets(value: unknown): readonly string[] {
  if (typeof value === "string") {
    return [value];
  }
  if (!isRecord(value)) {
    return [];
  }
  const preferred = ["import", "default", "types", "module", "require", "main"];
  const out: string[] = [];
  for (const key of preferred) {
    const child = value[key];
    if (typeof child === "string") {
      out.push(child);
    }
  }
  return out;
}

function explicitPackageEntryTargets(parsed: Record<string, unknown>): readonly string[] {
  return isRecord(parsed.exports)
    ? exportTargets(parsed.exports["."])
    : exportTargets(parsed.exports);
}

function packageEntryTargets(parsed: Record<string, unknown>): readonly string[] {
  const exportsTargets = explicitPackageEntryTargets(parsed);
  const fallback = [parsed.module, parsed.main, parsed.types].filter(
    (value): value is string => typeof value === "string",
  );
  const targets = [...new Set([...exportsTargets, ...fallback])];
  return targets.length > 0 || parsed.exports !== undefined ? targets : ["."];
}

function packageExports(parsed: Record<string, unknown>): readonly WorkspacePackageExport[] {
  if (!isRecord(parsed.exports)) {
    return [];
  }
  const out: WorkspacePackageExport[] = [];
  for (const [subpath, value] of Object.entries(parsed.exports)) {
    if (!subpath.startsWith("./") || subpath === ".") {
      continue;
    }
    const targets = exportTargets(value);
    if (targets.length > 0) {
      out.push({ subpath: subpath.slice(2), targets });
    }
  }
  return out;
}

const PACKAGE_DEPENDENCY_KINDS: readonly PackageDependencyKind[] = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
];

function packageDependencies(
  parsed: Record<string, unknown>,
): WorkspacePackageAlias["dependencies"] {
  const out: { name: string; kind: PackageDependencyKind }[] = [];
  const seen = new Set<string>();
  for (const kind of PACKAGE_DEPENDENCY_KINDS) {
    const deps = parsed[kind];
    if (!isRecord(deps)) {
      continue;
    }
    for (const name of Object.keys(deps).sort((a, b) => a.localeCompare(b))) {
      const key = `${kind}\0${name}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      out.push({ name, kind });
    }
  }
  return out;
}

function collectWorkspacePackages(
  scope: SearchScope,
  fs: WorkspaceFs,
  candidates: readonly { readonly relativePath: string }[],
  control: StructuralExecutionControl,
): MetadataCollection<WorkspacePackageAlias> {
  const packages: WorkspacePackageAlias[] = [];
  let filesSkipped = 0;
  let truncated = false;
  for (const candidate of candidates) {
    if (structuralExecutionStopped(control)) {
      truncated = true;
      break;
    }
    if (
      !isPackageJsonPath(candidate.relativePath) ||
      candidate.relativePath.includes("node_modules/")
    ) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(
        readWorkspaceFile(scope.workspace, candidate.relativePath, { maxBytes: 262_144 }, fs).text,
      );
    } catch {
      filesSkipped += 1;
      continue;
    }
    if (structuralExecutionStopped(control)) {
      truncated = true;
      break;
    }
    if (!isRecord(parsed) || typeof parsed.name !== "string" || parsed.name.length === 0) {
      continue;
    }
    packages.push({
      name: parsed.name,
      root: tsconfigDir(candidate.relativePath),
      manifestPath: candidate.relativePath,
      entryTargets: packageEntryTargets(parsed),
      ...(parsed.exports === undefined
        ? {}
        : { explicitEntryTargets: explicitPackageEntryTargets(parsed) }),
      exports: packageExports(parsed),
      dependencies: packageDependencies(parsed),
    });
  }
  return { items: packages, filesSkipped, truncated };
}

function collectGoModules(
  scope: SearchScope,
  fs: WorkspaceFs,
  candidates: readonly { readonly relativePath: string }[],
  control: StructuralExecutionControl,
): MetadataCollection<GoModuleAlias> {
  const modules: GoModuleAlias[] = [];
  let filesSkipped = 0;
  let truncated = false;
  for (const candidate of candidates) {
    if (structuralExecutionStopped(control)) {
      truncated = true;
      break;
    }
    if (!isGoModPath(candidate.relativePath)) {
      continue;
    }
    let text: string;
    try {
      text = readWorkspaceFile(
        scope.workspace,
        candidate.relativePath,
        { maxBytes: 65_536 },
        fs,
      ).text;
    } catch {
      filesSkipped += 1;
      continue;
    }
    if (structuralExecutionStopped(control)) {
      truncated = true;
      break;
    }
    // Leading whitespace is bounded so a run of blank lines cannot force the multiline
    // anchor to re-scan the remaining text from every line start (superlinear backtracking).
    // 500 is far beyond any realistic same-line indentation before a `module` directive
    // (real go.mod files use none) while still being small enough to keep the bounded
    // per-line scan fast even across a file that is nothing but blank lines.
    const modulePath = /^\s{0,500}module\s+(\S+)/mu.exec(text)?.[1];
    if (modulePath === undefined || modulePath.length === 0) {
      continue;
    }
    modules.push({ modulePath, root: tsconfigDir(candidate.relativePath) });
  }
  modules.sort((a, b) => b.modulePath.length - a.modulePath.length || a.root.localeCompare(b.root));
  return { items: modules, filesSkipped, truncated };
}

interface CompilerOptionsRead {
  readonly options?: Record<string, unknown> | undefined;
  readonly readFailed: boolean;
}

function readTsCompilerOptions(
  scope: SearchScope,
  fs: WorkspaceFs,
  relativePath: string,
): CompilerOptionsRead {
  try {
    const text = readWorkspaceFile(scope.workspace, relativePath, { maxBytes: 262_144 }, fs).text;
    const result = typeScriptCompiler().parseConfigFileTextToJson(relativePath, text);
    if (result.error !== undefined) return { readFailed: true };
    const parsed: unknown = result.config as unknown;
    const options =
      isRecord(parsed) && isRecord(parsed.compilerOptions) ? parsed.compilerOptions : undefined;
    return options === undefined ? { readFailed: false } : { options, readFailed: false };
  } catch {
    return { readFailed: true };
  }
}

function collectTsConfigAliases(
  aliases: TsPathAlias[],
  compilerOptions: Readonly<Record<string, unknown>>,
  configDir: string,
  baseUrl: string,
): void {
  if (!isRecord(compilerOptions.paths)) return;
  for (const [pattern, targets] of Object.entries(compilerOptions.paths)) {
    aliases.push({ configDir, baseUrl, pattern, targets: asStringArray(targets) });
  }
}

function collectExplicitSourceMapping(
  mappings: TsOutputSourceMapping[],
  options: Readonly<Record<string, unknown>>,
  configDir: string,
): void {
  if (typeof options.rootDir !== "string" || typeof options.outDir !== "string") return;
  mappings.push({ configDir, rootDir: options.rootDir, outDir: options.outDir });
}

function collectTsImportResolverConfig(
  scope: SearchScope,
  fs: WorkspaceFs,
  candidates: readonly { readonly relativePath: string }[],
  control: StructuralExecutionControl,
): TsImportResolverConfig {
  const aliases: TsPathAlias[] = [];
  const baseUrls: string[] = [];
  const sourceMappings: TsOutputSourceMapping[] = [];
  let filesSkipped = 0;
  let truncated = false;
  for (const candidate of candidates) {
    if (structuralExecutionStopped(control)) {
      truncated = true;
      break;
    }
    if (!isTsconfigPath(candidate.relativePath)) continue;
    const read = readTsCompilerOptions(scope, fs, candidate.relativePath);
    if (read.readFailed) filesSkipped += 1;
    if (structuralExecutionStopped(control)) {
      truncated = true;
      break;
    }
    const compilerOptions = read.options;
    if (compilerOptions === undefined) continue;
    const baseUrl = typeof compilerOptions.baseUrl === "string" ? compilerOptions.baseUrl : ".";
    const configDir = tsconfigDir(candidate.relativePath);
    collectExplicitSourceMapping(sourceMappings, compilerOptions, configDir);
    if (typeof compilerOptions.baseUrl === "string") {
      baseUrls.push(normalizeScopePath(posix.join(configDir, compilerOptions.baseUrl)));
    }
    collectTsConfigAliases(aliases, compilerOptions, configDir, baseUrl);
  }
  const packages = collectWorkspacePackages(scope, fs, candidates, control);
  const goModules = collectGoModules(scope, fs, candidates, control);
  return {
    aliases,
    baseUrls: [...new Set(baseUrls)],
    sourceMappings,
    packages: packages.items,
    goModules: goModules.items,
    filesSkipped: filesSkipped + packages.filesSkipped + goModules.filesSkipped,
    truncated: truncated || packages.truncated || goModules.truncated,
  };
}

function linkPackageDependencies(
  packages: readonly WorkspacePackageAlias[],
): readonly PackageDependencyEdge[] {
  const byName = new Map(packages.map((pkg) => [pkg.name, pkg]));
  const edges: PackageDependencyEdge[] = [];
  for (const source of packages) {
    for (const dependency of source.dependencies) {
      const target = byName.get(dependency.name);
      if (target === undefined || target.manifestPath === source.manifestPath) {
        continue;
      }
      edges.push({
        sourcePackage: source.name,
        sourcePath: source.manifestPath,
        targetPackage: target.name,
        targetPath: target.manifestPath,
        dependencyKind: dependency.kind,
        confidence: "resolved",
      });
    }
  }
  return edges.sort(
    (a, b) =>
      a.sourcePath.localeCompare(b.sourcePath) ||
      a.targetPath.localeCompare(b.targetPath) ||
      a.dependencyKind.localeCompare(b.dependencyKind),
  );
}

function wildcardSubstitution(pattern: string, value: string): string | undefined {
  const star = pattern.indexOf("*");
  if (star < 0) {
    return pattern === value ? "" : undefined;
  }
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  if (!value.startsWith(prefix) || !value.endsWith(suffix)) {
    return undefined;
  }
  return value.slice(prefix.length, value.length - suffix.length);
}

function applyWildcard(target: string, substitution: string): string {
  return target.includes("*") ? target.replaceAll("*", substitution) : target;
}

function aliasBase(alias: TsPathAlias, target: string): string {
  return normalizeScopePath(posix.join(alias.configDir, alias.baseUrl ?? ".", target));
}

function resolveTsAliasTarget(
  specifier: string,
  pathSet: ReadonlySet<string>,
  resolver: TsImportResolverConfig,
): string | undefined {
  for (const alias of resolver.aliases) {
    const substitution = wildcardSubstitution(alias.pattern, specifier);
    if (substitution === undefined) {
      continue;
    }
    for (const target of alias.targets) {
      const candidate = resolveCandidate(
        pathSet,
        aliasBase(alias, applyWildcard(target, substitution)),
        JS_EXTENSIONS,
      );
      if (candidate !== undefined) {
        return candidate;
      }
    }
  }
  for (const baseUrl of resolver.baseUrls) {
    const candidate = resolveCandidate(pathSet, posix.join(baseUrl, specifier), JS_EXTENSIONS);
    if (candidate !== undefined) {
      return candidate;
    }
  }
  return undefined;
}

function containedMappingDirectory(value: string): string | undefined {
  if (
    value.length === 0 ||
    posix.isAbsolute(value) ||
    value.includes("\\") ||
    /^[A-Za-z]:/u.test(value)
  )
    return undefined;
  const directory = posix.normalize(value);
  return directory === ".." || directory.startsWith("../") ? undefined : directory;
}

function owningPackageSourceMapping(
  pkg: WorkspacePackageAlias,
  mappings: readonly TsOutputSourceMapping[],
): TsOutputSourceMapping | undefined {
  const owning = mappings.filter((mapping) => mapping.configDir === pkg.root);
  const first = owning[0];
  return first !== undefined &&
    owning.every((mapping) => mapping.rootDir === first.rootDir && mapping.outDir === first.outDir)
    ? first
    : undefined;
}

function resolveMappedPackageSource(
  pathSet: ReadonlySet<string>,
  pkg: WorkspacePackageAlias,
  target: string,
  mappings: readonly TsOutputSourceMapping[],
): string | undefined {
  const mapping = owningPackageSourceMapping(pkg, mappings);
  if (mapping === undefined) return undefined;
  const root = containedMappingDirectory(mapping.rootDir);
  const output = containedMappingDirectory(mapping.outDir);
  const relativeTarget = containedMappingDirectory(target);
  if (root === undefined || output === undefined || relativeTarget === undefined || root === output)
    return undefined;
  const prefix = `${output}/`;
  if (!relativeTarget.startsWith(prefix)) return undefined;
  const source = posix.join(pkg.root, root, relativeTarget.slice(prefix.length));
  return resolveSourceSiblingCandidate(pathSet, source);
}

function resolvePackageTargetPath(
  pathSet: ReadonlySet<string>,
  pkg: WorkspacePackageAlias,
  target: string,
  mappings: readonly TsOutputSourceMapping[],
): string | undefined {
  return (
    resolveSourceSiblingCandidate(pathSet, posix.join(pkg.root, target)) ??
    resolveMappedPackageSource(pathSet, pkg, target, mappings)
  );
}

function resolveSourceSiblingCandidate(
  pathSet: ReadonlySet<string>,
  base: string,
): string | undefined {
  const direct = resolveCandidate(pathSet, base, JS_EXTENSIONS);
  if (direct !== undefined) {
    return direct;
  }
  const sourceSibling = base.replace(/\.(?:mjs|cjs|js|jsx)$/u, "");
  return sourceSibling === base
    ? undefined
    : resolveCandidate(pathSet, sourceSibling, JS_EXTENSIONS);
}

function resolveWorkspacePackageEntry(
  pathSet: ReadonlySet<string>,
  pkg: WorkspacePackageAlias,
  mappings: readonly TsOutputSourceMapping[],
  lexical: boolean,
): string | undefined {
  const targets = lexical ? (pkg.explicitEntryTargets ?? pkg.entryTargets) : pkg.entryTargets;
  for (const target of targets) {
    const resolved = resolvePackageTargetPath(pathSet, pkg, target, mappings);
    if (resolved !== undefined) return resolved;
  }
  return undefined;
}

function resolveWorkspacePackageSubpath(
  subpath: string,
  pathSet: ReadonlySet<string>,
  pkg: WorkspacePackageAlias,
  mappings: readonly TsOutputSourceMapping[],
  lexical: boolean,
): string | undefined {
  const exact = pkg.exports.find((item) => item.subpath === subpath);
  const wildcard = pkg.exports
    .map((item) => ({ item, substitution: wildcardSubstitution(item.subpath, subpath) }))
    .find((entry) => entry.substitution !== undefined);
  if (
    lexical &&
    pkg.explicitEntryTargets !== undefined &&
    exact === undefined &&
    wildcard === undefined
  )
    return undefined;
  const targets = exact?.targets ?? wildcard?.item.targets ?? [subpath];
  const substitution = wildcard?.substitution ?? "";
  for (const target of targets.map((candidate) => applyWildcard(candidate, substitution))) {
    const resolved = resolvePackageTargetPath(pathSet, pkg, target, mappings);
    if (resolved !== undefined) return resolved;
  }
  return undefined;
}

function resolveWorkspacePackageTarget(
  specifier: string,
  pathSet: ReadonlySet<string>,
  resolver: TsImportResolverConfig,
  lexical: boolean,
): string | undefined {
  for (const pkg of resolver.packages) {
    if (specifier === pkg.name)
      return resolveWorkspacePackageEntry(pathSet, pkg, resolver.sourceMappings, lexical);
    if (!specifier.startsWith(`${pkg.name}/`)) continue;
    const subpath = specifier.slice(pkg.name.length + 1);
    return resolveWorkspacePackageSubpath(subpath, pathSet, pkg, resolver.sourceMappings, lexical);
  }
  return undefined;
}

function resolveGoModuleTarget(
  specifier: string,
  pathSet: ReadonlySet<string>,
  resolver: TsImportResolverConfig,
): string | undefined {
  for (const module of resolver.goModules) {
    if (specifier !== module.modulePath && !specifier.startsWith(`${module.modulePath}/`)) {
      continue;
    }
    const subpath =
      specifier === module.modulePath ? "" : specifier.slice(module.modulePath.length + 1);
    const packageDir = normalizeScopePath(posix.join(module.root, subpath));
    const direct = resolveCandidate(pathSet, packageDir, ["go"]);
    if (direct !== undefined) {
      return direct;
    }
    const directory = resolveDirectoryCandidate(pathSet, packageDir, ["go"]);
    if (directory !== undefined) {
      return directory;
    }
  }
  return undefined;
}

function suffixCandidate(pathSet: ReadonlySet<string>, suffix: string): string | undefined {
  return findImportPathSuffix(pathSet, normalizeScopePath(suffix).toLowerCase());
}

function resolvePythonRelativeImport(
  importerPath: string,
  specifier: string,
  pathSet: ReadonlySet<string>,
): string | undefined {
  const leadingDots = /^\.+/u.exec(specifier)?.[0].length ?? 0;
  const moduleName = specifier.slice(leadingDots);
  if (leadingDots === 0 || moduleName.length === 0) {
    return undefined;
  }
  let baseDir = dirname(importerPath);
  for (let i = 1; i < leadingDots; i += 1) {
    baseDir = dirname(baseDir);
  }
  return resolveCandidate(
    pathSet,
    posix.join(baseDir, moduleName.replaceAll(".", "/")),
    PY_EXTENSIONS,
  );
}

type ImportResolution = Pick<CodeImportEdge, "targetPath" | "confidence">;

function importResolution(target: string | undefined): ImportResolution {
  return target === undefined
    ? { confidence: "heuristic" }
    : { targetPath: target, confidence: "resolved" };
}

function resolveLocalImport(
  edge: Omit<CodeImportEdge, "targetPath" | "confidence">,
  pathSet: ReadonlySet<string>,
): ImportResolution {
  const importerDir = dirname(edge.importerPath);
  const relativeBase = importerDir === "." ? "" : importerDir;
  const joined = edge.specifier.startsWith("/")
    ? edge.specifier.slice(1)
    : posix.join(relativeBase, edge.specifier);
  return importResolution(
    edge.language === "python"
      ? resolveCandidate(pathSet, joined, PY_EXTENSIONS)
      : resolveSourceSiblingCandidate(pathSet, joined),
  );
}

function resolveTypescriptImportTarget(
  specifier: string,
  pathSet: ReadonlySet<string>,
  resolver: TsImportResolverConfig,
  lexical = false,
): string | undefined {
  return (
    resolveTsAliasTarget(specifier, pathSet, resolver) ??
    resolveWorkspacePackageTarget(specifier, pathSet, resolver, lexical)
  );
}

function jvmSourceExtension(language: CodeImportEdge["language"]): string {
  switch (language) {
    case "kotlin":
      return "kt";
    case "scala":
      return "scala";
    case "groovy":
      return "groovy";
    default:
      return "java";
  }
}

function resolveJvmImport(
  language: CodeImportEdge["language"],
  specifier: string,
  pathSet: ReadonlySet<string>,
): ImportResolution {
  const sourceExtension = jvmSourceExtension(language);
  return importResolution(
    suffixCandidate(pathSet, `${specifier.replaceAll(".", "/")}.${sourceExtension}`),
  );
}

function resolvePythonImport(specifier: string, pathSet: ReadonlySet<string>): ImportResolution {
  const modulePath = specifier.replaceAll(".", "/");
  return importResolution(
    resolveCandidate(pathSet, modulePath, PY_EXTENSIONS) ??
      suffixCandidate(pathSet, `${modulePath}.py`) ??
      suffixCandidate(pathSet, `${modulePath}/__init__.py`),
  );
}

function resolveGoImport(
  specifier: string,
  pathSet: ReadonlySet<string>,
  resolver: TsImportResolverConfig,
): ImportResolution {
  return importResolution(
    resolveGoModuleTarget(specifier, pathSet, resolver) ??
      suffixCandidate(pathSet, `${specifier.replace(/^.*?\//u, "")}.go`) ??
      suffixCandidate(pathSet, specifier),
  );
}

function resolveFallbackImport(
  edge: Omit<CodeImportEdge, "targetPath" | "confidence">,
  pathSet: ReadonlySet<string>,
): ImportResolution {
  const parts = edge.specifier.split(/[/.]/u);
  let last: string | undefined;
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index];
    if (part !== undefined && part.length > 0) {
      last = part;
      break;
    }
  }
  return importResolution(
    last === undefined
      ? undefined
      : suffixCandidate(pathSet, `${last}.${extension(edge.importerPath)}`),
  );
}

function resolveImportTarget(
  edge: Omit<CodeImportEdge, "targetPath" | "confidence">,
  pathSet: ReadonlySet<string>,
  resolver: TsImportResolverConfig,
): Pick<CodeImportEdge, "targetPath" | "confidence"> {
  const specifier = edge.specifier;
  if (edge.language === "python" && specifier.startsWith(".")) {
    return importResolution(resolvePythonRelativeImport(edge.importerPath, specifier, pathSet));
  }
  if (specifier.startsWith(".") || specifier.startsWith("/")) {
    return resolveLocalImport(edge, pathSet);
  }
  if (specifier.startsWith("@/")) {
    return importResolution(resolveCandidate(pathSet, `src/${specifier.slice(2)}`, JS_EXTENSIONS));
  }
  switch (edge.language) {
    case "typescript":
    case "javascript": {
      const target = resolveTypescriptImportTarget(specifier, pathSet, resolver);
      return target === undefined ? resolveFallbackImport(edge, pathSet) : importResolution(target);
    }
    case "java":
    case "kotlin":
    case "scala":
    case "groovy":
      return resolveJvmImport(edge.language, specifier, pathSet);
    case "python":
      return resolvePythonImport(specifier, pathSet);
    case "go":
      return resolveGoImport(specifier, pathSet, resolver);
    default:
      return resolveFallbackImport(edge, pathSet);
  }
}

function quotedImportSpecifier(text: string, quoteIndex: number): string | undefined {
  const quote = text.charAt(quoteIndex);
  if (quote !== '"' && quote !== "'") return undefined;
  for (let index = quoteIndex + 1; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (char === "\n" || char === "\r") return undefined;
    if (char === '"' || char === "'") {
      return index === quoteIndex + 1 ? undefined : text.slice(quoteIndex + 1, index);
    }
  }
  return undefined;
}

function staticImportQuoteIndex(text: string, start: number): number | undefined {
  for (let index = start + 1; index < text.length - "from".length; index += 1) {
    if (!/[ \t]/u.test(text.charAt(index - 1)) || !text.startsWith("from", index)) continue;
    const afterKeyword = index + "from".length;
    if (!/[ \t]/u.test(text.charAt(afterKeyword))) continue;
    let quoteIndex = afterKeyword + 1;
    while (/[ \t]/u.test(text.charAt(quoteIndex))) quoteIndex += 1;
    if (text.charAt(quoteIndex) === '"' || text.charAt(quoteIndex) === "'") return quoteIndex;
  }
  return undefined;
}

function polyglotStaticImportSpecifier(line: string): string | undefined {
  const text = line.trimStart();
  if (!text.startsWith("import")) return undefined;
  const afterKeyword = "import".length;
  if (!/[ \t]/u.test(text.charAt(afterKeyword))) return undefined;
  let clauseStart = afterKeyword;
  while (/[ \t]/u.test(text.charAt(clauseStart))) clauseStart += 1;
  if (text.charAt(clauseStart) === '"' || text.charAt(clauseStart) === "'") {
    return quotedImportSpecifier(text, clauseStart);
  }
  const quoteIndex = staticImportQuoteIndex(text, clauseStart);
  return quoteIndex === undefined ? undefined : quotedImportSpecifier(text, quoteIndex);
}

function collectImportEdges(
  file: SourceFile,
  pathSet: ReadonlySet<string>,
  resolver: TsImportResolverConfig,
): readonly CodeImportEdge[] {
  if (file.syntaxTree !== undefined) {
    return collectTypescriptImportEdges(file, pathSet, resolver);
  }
  const edges: CodeImportEdge[] = [];
  const lines = file.text.split(/\r?\n/u);
  let inGoImportBlock = false;
  lines.forEach((line, index) => {
    const lineNo = index + 1;
    const emit = (kind: "import" | "export", specifier: string): void => {
      const partial = {
        kind,
        importerPath: file.scopePath,
        importerLine: lineNo,
        specifier,
        language: file.language,
        parser: "polyglot-regex",
      } satisfies Omit<CodeImportEdge, "targetPath" | "confidence">;
      edges.push({ ...partial, ...resolveImportTarget(partial, pathSet, resolver) });
    };
    const staticImport = polyglotStaticImportSpecifier(line);
    if (staticImport !== undefined) emit("import", staticImport);
    for (const pattern of [
      /\bimport\s*\(\s*["']([^"'\n]+)["']\s*\)/u,
      /\brequire\s*\(\s*["']([^"'\n]+)["']\s*\)/u,
    ]) {
      const match = pattern.exec(line);
      if (match?.[1] !== undefined) emit("import", match[1]);
    }
    const exportMatch = /^\s*export\s+(?:\*|\{[^}]*\})\s+from\s+["']([^"'\n]+)["']/u.exec(line);
    if (exportMatch?.[1] !== undefined) emit("export", exportMatch[1]);
    const javaMatch =
      /^\s*import\s+(?:static\s+)?([A-Za-z_][\w.*]*(?:\.[A-Za-z_][\w*]*)?)\s*;/u.exec(line);
    if (javaMatch?.[1] !== undefined) emit("import", javaMatch[1].replace(/\.\*$/u, ""));
    const pythonFrom = /^\s*from\s+(\.*[A-Za-z_][\w.]*)\s+import\b/u.exec(line);
    if (pythonFrom?.[1] !== undefined) emit("import", pythonFrom[1]);
    const pythonImport = /^\s*import\s+([A-Za-z_][\w.]*)(?:\s+as\s+\w+)?/u.exec(line);
    if (pythonImport?.[1] !== undefined) emit("import", pythonImport[1]);
    if (/^\s*import\s*\(\s*$/u.test(line)) {
      inGoImportBlock = true;
      return;
    }
    if (inGoImportBlock && /^\s*\)/u.test(line)) {
      inGoImportBlock = false;
      return;
    }
    const goImport =
      /^\s*import\s+"([^"]+)"/u.exec(line) ??
      (inGoImportBlock ? /^\s*(?:\w+\s+)?["']([^"']+)["']/u.exec(line) : null);
    if (goImport?.[1] !== undefined) emit("import", goImport[1]);
    const rustUse = /^\s*(?:pub\s+)?(?:use|mod)\s+([A-Za-z_][\w:]*)/u.exec(line);
    if (rustUse?.[1] !== undefined) emit("import", rustUse[1].replaceAll("::", "/"));
    const csharpUsing = /^\s*using\s+([A-Za-z_][\w.]*)\s*;/u.exec(line);
    if (csharpUsing?.[1] !== undefined) emit("import", csharpUsing[1]);
  });
  return edges;
}

function collectTypescriptImportEdges(
  file: SourceFile,
  pathSet: ReadonlySet<string>,
  resolver: TsImportResolverConfig,
): readonly CodeImportEdge[] {
  const edges: CodeImportEdge[] = [];
  const sourceFile = file.syntaxTree;
  if (sourceFile === undefined) {
    return edges;
  }
  const emit = (kind: "import" | "export", node: ts.Node, specifier: string): void => {
    const partial = {
      kind,
      importerPath: file.scopePath,
      importerLine: nodeStartLine(sourceFile, node),
      specifier,
      language: file.language,
      parser: "typescript-compiler-ast",
    } satisfies Omit<CodeImportEdge, "targetPath" | "confidence">;
    edges.push({ ...partial, ...resolveImportTarget(partial, pathSet, resolver) });
  };
  const visit = (node: ts.Node): void => {
    if (typeScriptCompiler().isImportDeclaration(node)) {
      const specifier = stringLiteralText(node.moduleSpecifier);
      if (specifier !== undefined) {
        emit("import", node, specifier);
      }
    } else if (typeScriptCompiler().isExportDeclaration(node)) {
      const specifier = stringLiteralText(node.moduleSpecifier);
      if (specifier !== undefined) {
        emit("export", node, specifier);
      }
    } else if (
      typeScriptCompiler().isImportEqualsDeclaration(node) &&
      typeScriptCompiler().isExternalModuleReference(node.moduleReference)
    ) {
      const specifier = stringLiteralText(node.moduleReference.expression);
      if (specifier !== undefined) {
        emit("import", node, specifier);
      }
    } else if (typeScriptCompiler().isCallExpression(node)) {
      const [firstArg] = node.arguments;
      const specifier = stringLiteralText(firstArg);
      if (
        specifier !== undefined &&
        (node.expression.kind === typeScriptCompiler().SyntaxKind.ImportKeyword ||
          (typeScriptCompiler().isIdentifier(node.expression) &&
            node.expression.text === "require"))
      ) {
        emit("import", node, specifier);
      }
    }
    typeScriptCompiler().forEachChild(node, visit);
  };
  visit(sourceFile);
  return edges;
}

const resolvedImportsByInventory = new WeakMap<
  readonly CodeImportEdge[],
  ReadonlyMap<string, readonly CodeImportEdge[]>
>();

// Internal immutable-inventory seam; absent from the public package surface.
export function resolvedImportEdgesForFile(
  scopePath: string,
  imports: readonly CodeImportEdge[],
): readonly CodeImportEdge[] {
  let byFile = resolvedImportsByInventory.get(imports);
  if (byFile === undefined) {
    const grouped = new Map<string, CodeImportEdge[]>();
    for (const edge of imports) {
      if (edge.targetPath === undefined) continue;
      const importerPath = edge.importerPath;
      const fileEdges = grouped.get(importerPath) ?? [];
      fileEdges.push(edge);
      grouped.set(importerPath, fileEdges);
    }
    byFile = grouped;
    resolvedImportsByInventory.set(imports, byFile);
  }
  return byFile.get(scopePath) ?? [];
}

function resolvedTargetsBySpecifier(
  file: SourceFile,
  imports: readonly CodeImportEdge[],
  kind?: CodeImportEdge["kind"],
): ReadonlyMap<string, string> {
  const targets = new Map<string, string>();
  for (const edge of resolvedImportEdgesForFile(file.scopePath, imports)) {
    if (edge.targetPath === undefined) continue;
    if (kind !== undefined && edge.kind !== kind) continue;
    targets.set(edge.specifier, edge.targetPath);
  }
  return targets;
}

function certifiedModuleImportPath(
  edge: CodeImportEdge,
  pathSet: ReadonlySet<string>,
  resolver: TsImportResolverConfig,
): string | undefined {
  if (edge.language !== "typescript" && edge.language !== "javascript") return undefined;
  if (edge.specifier.startsWith(".") || edge.specifier.startsWith("/"))
    return resolveLocalImport(edge, pathSet).targetPath;
  if (edge.specifier.startsWith("@/"))
    return resolveCandidate(pathSet, `src/${edge.specifier.slice(2)}`, JS_EXTENSIONS);
  return resolveTypescriptImportTarget(edge.specifier, pathSet, resolver, true);
}

function certifiedModuleImportsByFile(
  imports: readonly CodeImportEdge[],
  pathSet: ReadonlySet<string>,
  resolver: TsImportResolverConfig,
  control: StructuralExecutionControl,
): TypescriptReExportResolverContext["moduleImportsByFile"] {
  const files = new Map<string, Map<string, string>>();
  for (const edge of imports) {
    if (structuralExecutionStopped(control)) return new Map();
    const target = certifiedModuleImportPath(edge, pathSet, resolver);
    if (target === undefined || target !== edge.targetPath) continue;
    const targets = files.get(edge.importerPath) ?? new Map<string, string>();
    targets.set(edge.specifier, target);
    files.set(edge.importerPath, targets);
  }
  return files;
}

function appendTypescriptImportBinding(
  bindings: CodeImportBinding[],
  file: SourceFile,
  resolver: TypescriptReExportResolverContext,
  targetBySpecifier: ReadonlyMap<string, string>,
  binding: {
    readonly specifier: string;
    readonly localName: string;
    readonly importedName: string;
    readonly runtimeBinding: boolean;
  },
): void {
  const { specifier, localName, importedName, runtimeBinding } = binding;
  const targetPath = targetBySpecifier.get(specifier);
  if (targetPath === undefined) return;
  const resolved = resolveTypescriptReExportedSymbol(targetPath, importedName, resolver);
  const lexical =
    runtimeBinding &&
    resolver.moduleImportsByFile.get(file.scopePath)?.get(specifier) === targetPath
      ? resolveTypescriptReExportedSymbol(targetPath, importedName, resolver, new Set(), 0, true)
      : undefined;
  bindings.push({
    importerPath: file.scopePath,
    localName,
    importedName: resolved?.importedName ?? importedName,
    targetPath: resolved?.targetPath ?? targetPath,
    ...(lexical?.symbol === undefined ? {} : { lexicalTarget: lexical.symbol }),
  });
}

function appendTypescriptImportDeclarationBindings(
  bindings: CodeImportBinding[],
  file: SourceFile,
  resolver: TypescriptReExportResolverContext,
  targetBySpecifier: ReadonlyMap<string, string>,
  statement: ts.ImportDeclaration,
): void {
  const specifier = stringLiteralText(statement.moduleSpecifier);
  const clause = statement.importClause;
  if (specifier === undefined || clause === undefined) return;
  if (clause.name !== undefined) {
    appendTypescriptImportBinding(bindings, file, resolver, targetBySpecifier, {
      specifier,
      localName: clause.name.text,
      importedName: "default",
      runtimeBinding: clause.phaseModifier !== typeScriptCompiler().SyntaxKind.TypeKeyword,
    });
  }
  if (
    clause.namedBindings === undefined ||
    !typeScriptCompiler().isNamedImports(clause.namedBindings)
  )
    return;
  for (const element of clause.namedBindings.elements) {
    appendTypescriptImportBinding(bindings, file, resolver, targetBySpecifier, {
      specifier,
      localName: element.name.text,
      importedName: element.propertyName?.text ?? element.name.text,
      runtimeBinding:
        clause.phaseModifier !== typeScriptCompiler().SyntaxKind.TypeKeyword && !element.isTypeOnly,
    });
  }
}

function collectTypescriptImportBindings(
  file: SourceFile,
  imports: readonly CodeImportEdge[],
  resolver: TypescriptReExportResolverContext,
): readonly CodeImportBinding[] {
  const sourceFile = file.syntaxTree;
  if (sourceFile === undefined) {
    return [];
  }
  const targetBySpecifier = resolvedTargetsBySpecifier(file, imports);
  const bindings: CodeImportBinding[] = [];
  for (const statement of sourceFile.statements) {
    if (!typeScriptCompiler().isImportDeclaration(statement)) continue;
    appendTypescriptImportDeclarationBindings(
      bindings,
      file,
      resolver,
      targetBySpecifier,
      statement,
    );
  }
  return bindings;
}

/**
 * Strips a trailing `# comment` (and any whitespace immediately before the `#`) from a single
 * source line. Implemented with plain string operations rather than `/\s*#.*$/` because that
 * pattern is unanchored at the start: when no `#` is present, the regex engine retries the
 * leading `\s*` backtrack at every character position, giving O(n^2) behavior on long
 * whitespace-heavy input.
 */
function skipLeadingDots(line: string, start: number, max: number): number {
  let index = start;
  while (index < line.length && index - start < max && line.charAt(index) === ".") {
    index += 1;
  }
  return index;
}

function stripPythonLineComment(text: string): string {
  const hashIndex = text.indexOf("#");
  if (hashIndex < 0) {
    return text;
  }
  let end = hashIndex;
  while (end > 0 && /\s/u.test(text[end - 1] ?? "")) {
    end -= 1;
  }
  return text.slice(0, end);
}

function buildPythonTargetBySpecifier(
  scopePath: string,
  imports: readonly CodeImportEdge[],
): ReadonlyMap<string, string> {
  const targetBySpecifier = new Map<string, string>();
  for (const edge of resolvedImportEdgesForFile(scopePath, imports)) {
    if (edge.targetPath !== undefined) {
      targetBySpecifier.set(edge.specifier, edge.targetPath);
    }
  }
  return targetBySpecifier;
}

// Parses the comma-separated `import` clause of a single resolved `from ... import ...` line
// (already stripped of its trailing comment and any parens) into individual bindings, handling
// the optional `as alias` form per part.
function collectPythonImportListBindings(
  scopePath: string,
  targetPath: string,
  importList: string,
): readonly CodeImportBinding[] {
  const bindings: CodeImportBinding[] = [];
  for (const part of importList.split(",")) {
    const importMatch = /^\s*([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?\s*$/u.exec(part);
    if (importMatch?.[1] === undefined) {
      continue;
    }
    bindings.push({
      importerPath: scopePath,
      localName: importMatch[2] ?? importMatch[1],
      importedName: importMatch[1],
      targetPath,
    });
  }
  return bindings;
}

function collectPolyglotImportBindings(
  file: SourceFile,
  imports: readonly CodeImportEdge[],
): readonly CodeImportBinding[] {
  if (file.language !== "python") {
    return [];
  }
  const targetBySpecifier = buildPythonTargetBySpecifier(file.scopePath, imports);
  const bindings: CodeImportBinding[] = [];
  const lines = file.text.split(/\r?\n/u);
  for (const line of lines) {
    // The former single regex let `\.{0,100}` (leading relative-import dots) and the trailing
    // `[\w.]{0,2000}` (rest of the dotted name) both claim the same `.` characters — bounding
    // each side caps the *worst-case* cost but doesn't remove that overlap, which is the shape
    // S8786 flags regardless of the bound. Consuming the leading dots with a manual, deterministic
    // scan first (still capped at 100, matching the original's realistic-depth ceiling) leaves the
    // regex below with disjoint atoms: `[\w.]{0,2000}` no longer shares any character with what
    // precedes it, so there is nothing left to backtrack between.
    const fromMatch = /^\s*from\s+/u.exec(line);
    if (fromMatch === null) {
      continue;
    }
    const afterFrom = fromMatch[0].length;
    const dotsEnd = skipLeadingDots(line, afterFrom, 100);
    // The trailing `(.+)$` capture is just "everything left on the line" — expressible as a plain
    // slice with no regex needed, which also removes the SonarCloud S8786 shape flag on a bounded
    // class immediately preceding an unbounded one (even though the required literal "import"
    // between them already made the original safe in practice; the empirical benchmark for this
    // exact regex showed clean linear scaling before this change too).
    const nameMatch = /^([A-Za-z_][\w.]{0,2000})\s+import\s+/u.exec(line.slice(dotsEnd));
    if (nameMatch?.[1] === undefined) {
      continue;
    }
    const importListRestOfLine = line.slice(dotsEnd + nameMatch[0].length);
    if (importListRestOfLine.length === 0) {
      continue;
    }
    const specifier = line.slice(afterFrom, dotsEnd) + nameMatch[1];
    const targetPath = targetBySpecifier.get(specifier);
    if (targetPath === undefined) {
      continue;
    }
    const importList = stripPythonLineComment(importListRestOfLine).replace(/[()]/gu, "");
    bindings.push(...collectPythonImportListBindings(file.scopePath, targetPath, importList));
  }
  return bindings;
}

function appendTypescriptReExportBindings(
  bindings: TypescriptReExportBinding[],
  exporterPath: string,
  targetBySpecifier: ReadonlyMap<string, string>,
  statement: ts.ExportDeclaration,
): void {
  const specifier = stringLiteralText(statement.moduleSpecifier);
  if (specifier === undefined) return;
  const targetPath = targetBySpecifier.get(specifier);
  const clause = statement.exportClause;
  if (clause === undefined) {
    bindings.push({
      exporterPath,
      targetPath,
      specifier,
      ...(statement.isTypeOnly ? { typeOnly: true } : {}),
    });
    return;
  }
  if (!typeScriptCompiler().isNamedExports(clause)) return;
  for (const element of clause.elements) {
    bindings.push({
      exporterPath,
      exportedName: element.name.text,
      importedName: element.propertyName?.text ?? element.name.text,
      targetPath,
      specifier,
      ...(statement.isTypeOnly || element.isTypeOnly ? { typeOnly: true } : {}),
    });
  }
}

function collectTypescriptReExportBindings(
  file: SourceFile,
  imports: readonly CodeImportEdge[],
): readonly TypescriptReExportBinding[] {
  const sourceFile = file.syntaxTree;
  if (sourceFile === undefined) {
    return [];
  }
  const targetBySpecifier = resolvedTargetsBySpecifier(file, imports, "export");
  const bindings: TypescriptReExportBinding[] = [];
  for (const statement of sourceFile.statements) {
    if (!typeScriptCompiler().isExportDeclaration(statement)) continue;
    appendTypescriptReExportBindings(bindings, file.scopePath, targetBySpecifier, statement);
  }
  return bindings;
}

function hasDefaultModifier(node: ts.Node): boolean {
  return (
    typeScriptCompiler().canHaveModifiers(node) &&
    typeScriptCompiler()
      .getModifiers(node)
      ?.some((modifier) => modifier.kind === typeScriptCompiler().SyntaxKind.DefaultKeyword) ===
      true
  );
}

function defaultExportNames(statement: ts.Statement): readonly string[] {
  if (
    (typeScriptCompiler().isFunctionDeclaration(statement) ||
      typeScriptCompiler().isClassDeclaration(statement)) &&
    hasDefaultModifier(statement)
  ) {
    return [declarationNameText(statement.name) ?? "default"];
  }
  if (typeScriptCompiler().isExportAssignment(statement) && !statement.isExportEquals) {
    return [
      typeScriptCompiler().isIdentifier(statement.expression)
        ? statement.expression.text
        : "default",
    ];
  }
  if (
    !typeScriptCompiler().isExportDeclaration(statement) ||
    statement.moduleSpecifier !== undefined ||
    statement.exportClause === undefined ||
    !typeScriptCompiler().isNamedExports(statement.exportClause)
  ) {
    return [];
  }
  return statement.exportClause.elements
    .filter((element) => element.name.text === "default")
    .map((element) => element.propertyName?.text ?? element.name.text);
}

function collectTypescriptDefaultExports(file: SourceFile): readonly TypescriptDefaultExport[] {
  const sourceFile = file.syntaxTree;
  if (sourceFile === undefined) {
    return [];
  }
  const defaults: TypescriptDefaultExport[] = [];
  for (const statement of sourceFile.statements) {
    for (const symbolName of defaultExportNames(statement)) {
      defaults.push({ scopePath: file.scopePath, symbolName });
    }
  }
  return defaults;
}

function topLevelSymbolDeclarations(statement: ts.Statement): readonly ts.Node[] {
  const compiler = typeScriptCompiler();
  if (compiler.isVariableStatement(statement)) return [...statement.declarationList.declarations];
  return [statement];
}

function declarationGeometryKey(
  range: LineRange,
  span: CodeSymbol["declarationSpan"],
): string | undefined {
  if (span === undefined) return undefined;
  return [range.startLine, range.endLine, span.startColumn, span.endLine, span.endColumn].join(":");
}

function symbolsByDeclarationGeometry(
  symbols: readonly CodeSymbol[],
): ReadonlyMap<string, readonly CodeSymbol[]> {
  const byGeometry = new Map<string, CodeSymbol[]>();
  for (const symbol of symbols) {
    const key = declarationGeometryKey(symbol.lineRange, symbol.declarationSpan);
    if (key === undefined) continue;
    const bucket = byGeometry.get(key);
    if (bucket === undefined) byGeometry.set(key, [symbol]);
    else bucket.push(symbol);
  }
  return byGeometry;
}

function appendDeclaredSymbols(
  byName: Map<string, CodeSymbol[]>,
  byGeometry: ReadonlyMap<string, readonly CodeSymbol[]>,
  source: ts.SourceFile,
  declaration: ts.Node,
): void {
  const span = nodeSourceSpan(source, declaration);
  const range = nodeLineRange(source, declaration);
  const key = declarationGeometryKey(range, span);
  for (const symbol of byGeometry.get(key ?? "") ?? []) {
    if (!sameLineRange(symbol.lineRange, range) || !sameSourceSpan(symbol.declarationSpan, span))
      continue;
    const bucket = byName.get(symbol.name);
    if (bucket === undefined) byName.set(symbol.name, [symbol]);
    else bucket.push(symbol);
  }
}

function topLevelDeclaredSymbols(
  file: SourceFile,
  symbols: readonly CodeSymbol[],
): ReadonlyMap<string, readonly CodeSymbol[]> {
  const source = file.syntaxTree;
  const byName = new Map<string, CodeSymbol[]>();
  if (source === undefined) return byName;
  const byGeometry = symbolsByDeclarationGeometry(symbols);
  for (const statement of source.statements) {
    for (const declaration of topLevelSymbolDeclarations(statement)) {
      appendDeclaredSymbols(byName, byGeometry, source, declaration);
    }
  }
  return byName;
}

function hasExportModifier(node: ts.Node): boolean {
  const compiler = typeScriptCompiler();
  return (
    compiler.canHaveModifiers(node) &&
    compiler
      .getModifiers(node)
      ?.some((modifier) => modifier.kind === compiler.SyntaxKind.ExportKeyword) === true
  );
}

function localModuleExportNames(
  statement: ts.Statement,
): readonly { readonly name: string; readonly local: string }[] {
  const compiler = typeScriptCompiler();
  if (compiler.isExportDeclaration(statement)) {
    if (
      statement.moduleSpecifier !== undefined ||
      statement.isTypeOnly ||
      statement.exportClause === undefined ||
      !compiler.isNamedExports(statement.exportClause)
    )
      return [];
    return statement.exportClause.elements
      .filter((element) => !element.isTypeOnly)
      .map((element) => ({
        name: element.name.text,
        local: element.propertyName?.text ?? element.name.text,
      }));
  }
  if (compiler.isExportAssignment(statement) && !statement.isExportEquals) {
    return [
      {
        name: "default",
        local: compiler.isIdentifier(statement.expression) ? statement.expression.text : "default",
      },
    ];
  }
  if (!hasExportModifier(statement)) return [];
  return topLevelSymbolDeclarations(statement).flatMap((node) => {
    const name =
      callableDeclarationName(node) ??
      (compiler.isClassDeclaration(node) ? declarationNameText(node.name) : undefined);
    return name === undefined
      ? []
      : [{ name: hasDefaultModifier(statement) ? "default" : name, local: name }];
  });
}

function collectTypescriptModuleExports(
  file: SourceFile,
  symbols: readonly CodeSymbol[],
): ReadonlyMap<string, readonly CodeSymbol[]> {
  const exports = new Map<string, CodeSymbol[]>();
  if (file.syntaxTree === undefined) return exports;
  const local = topLevelDeclaredSymbols(file, symbols);
  for (const statement of file.syntaxTree.statements) {
    for (const binding of localModuleExportNames(statement)) {
      exports.set(binding.name, [
        ...(exports.get(binding.name) ?? []),
        ...(local.get(binding.local) ?? []),
      ]);
    }
  }
  return exports;
}

function moduleExportsByFile(
  files: readonly SourceFile[],
  symbolsByFile: ReadonlyMap<string, readonly CodeSymbol[]>,
  control: StructuralExecutionControl,
): TypescriptReExportResolverContext["moduleExportsByFile"] {
  const exports = new Map<string, ReadonlyMap<string, readonly CodeSymbol[]>>();
  for (const file of files) {
    if (structuralExecutionStopped(control)) return new Map();
    if (file.syntaxTree === undefined || file.partial) continue;
    exports.set(
      file.scopePath,
      collectTypescriptModuleExports(file, symbolsByFile.get(file.scopePath) ?? []),
    );
  }
  return structuralExecutionStopped(control) ? new Map() : exports;
}

function buildTypescriptReExportResolverContext(
  reExports: readonly TypescriptReExportBinding[],
  defaultExports: readonly TypescriptDefaultExport[],
  symbols: readonly CodeSymbol[],
  files: readonly SourceFile[],
  control: StructuralExecutionControl,
  moduleImports: TypescriptReExportResolverContext["moduleImportsByFile"],
): TypescriptReExportResolverContext {
  const reExportsByFile = new Map<string, TypescriptReExportBinding[]>();
  for (const binding of reExports) {
    reExportsByFile.set(binding.exporterPath, [
      ...(reExportsByFile.get(binding.exporterPath) ?? []),
      binding,
    ]);
  }
  const defaultExportsByFile = new Map<string, string[]>();
  for (const item of defaultExports) {
    defaultExportsByFile.set(item.scopePath, [
      ...(defaultExportsByFile.get(item.scopePath) ?? []),
      item.symbolName,
    ]);
  }
  const symbolsByFile = new Map<string, CodeSymbol[]>();
  for (const symbol of symbols) {
    const bucket = symbolsByFile.get(symbol.scopePath);
    if (bucket === undefined) symbolsByFile.set(symbol.scopePath, [symbol]);
    else bucket.push(symbol);
  }
  return {
    reExportsByFile,
    defaultExportsByFile,
    symbolsByFile,
    moduleExportsByFile: moduleExportsByFile(files, symbolsByFile, control),
    moduleImportsByFile: moduleImports,
  };
}

function fileDefinesTypescriptSymbol(
  resolver: TypescriptReExportResolverContext,
  scopePath: string,
  symbolName: string,
): boolean {
  return (resolver.symbolsByFile.get(scopePath) ?? []).some((symbol) => symbol.name === symbolName);
}

interface TypescriptReExportResolutionRequest {
  readonly exportedName: string;
  readonly resolver: TypescriptReExportResolverContext;
  readonly seen: ReadonlySet<string>;
  readonly depth: number;
  readonly lexical: boolean;
}

function resolveDefaultTypescriptExport(
  exporterPath: string,
  resolver: TypescriptReExportResolverContext,
): ResolvedTypescriptImportTarget | undefined {
  for (const symbolName of resolver.defaultExportsByFile.get(exporterPath) ?? []) {
    if (fileDefinesTypescriptSymbol(resolver, exporterPath, symbolName)) {
      return { targetPath: exporterPath, importedName: symbolName };
    }
  }
  return undefined;
}

function resolveTypescriptReExportBinding(
  binding: TypescriptReExportBinding,
  importedName: string,
  request: TypescriptReExportResolutionRequest,
): ResolvedTypescriptImportTarget | undefined {
  if (binding.targetPath === undefined)
    return request.lexical
      ? blockedTypescriptExport(binding.exporterPath, importedName)
      : undefined;
  if (
    request.lexical &&
    request.resolver.moduleImportsByFile.get(binding.exporterPath)?.get(binding.specifier) !==
      binding.targetPath
  )
    return blockedTypescriptExport(binding.targetPath, importedName);
  const resolved = resolveTypescriptReExportedSymbol(
    binding.targetPath,
    importedName,
    request.resolver,
    request.seen,
    request.depth + 1,
    request.lexical,
  );
  if (resolved !== undefined || request.lexical) return resolved;
  return fileDefinesTypescriptSymbol(request.resolver, binding.targetPath, importedName)
    ? { targetPath: binding.targetPath, importedName }
    : undefined;
}

function resolveNamedTypescriptReExport(
  bindings: readonly TypescriptReExportBinding[],
  request: TypescriptReExportResolutionRequest,
): ResolvedTypescriptImportTarget | undefined {
  if (request.lexical) {
    const matching = bindings.filter((binding) => binding.exportedName === request.exportedName);
    if (matching.length !== 1 || matching[0]?.importedName === undefined)
      return matching.length === 0
        ? undefined
        : blockedTypescriptExport(matching[0]?.exporterPath ?? "", request.exportedName);
    return resolveTypescriptReExportBinding(matching[0], matching[0].importedName, request);
  }
  for (const binding of bindings) {
    if (binding.exportedName !== request.exportedName || binding.importedName === undefined) {
      continue;
    }
    const resolved = resolveTypescriptReExportBinding(binding, binding.importedName, request);
    if (resolved !== undefined) return resolved;
  }
  return undefined;
}

function resolveWildcardTypescriptReExport(
  bindings: readonly TypescriptReExportBinding[],
  request: TypescriptReExportResolutionRequest,
): ResolvedTypescriptImportTarget | undefined {
  if (request.lexical) {
    const resolutions = bindings
      .filter((binding) => binding.exportedName === undefined)
      .map((binding) => resolveTypescriptReExportBinding(binding, request.exportedName, request));
    const blocked = resolutions.find((target) => target?.blocked === true);
    if (blocked !== undefined) return blocked;
    const targets = resolutions.filter((target) => target?.symbol !== undefined);
    const first = targets[0];
    if (first === undefined) return undefined;
    return targets.every((target) => target?.symbol === first.symbol)
      ? first
      : blockedTypescriptExport(first.targetPath, request.exportedName);
  }
  for (const binding of bindings) {
    if (binding.exportedName !== undefined) continue;
    const resolved = resolveTypescriptReExportBinding(binding, request.exportedName, request);
    if (resolved !== undefined) return resolved;
  }
  return undefined;
}

function blockedTypescriptExport(
  targetPath: string,
  importedName: string,
): ResolvedTypescriptImportTarget {
  return { targetPath, importedName, blocked: true };
}

function directLexicalModuleExport(
  exporterPath: string,
  exportedName: string,
  resolver: TypescriptReExportResolverContext,
): ResolvedTypescriptImportTarget | undefined {
  const exports = resolver.moduleExportsByFile.get(exporterPath);
  if (exports === undefined) return blockedTypescriptExport(exporterPath, exportedName);
  const local = exports.get(exportedName);
  if (local === undefined) return undefined;
  if (
    (resolver.reExportsByFile.get(exporterPath) ?? []).some(
      (binding) => binding.typeOnly !== true && binding.exportedName === exportedName,
    )
  )
    return blockedTypescriptExport(exporterPath, exportedName);
  const symbol = local.length === 1 ? local[0] : undefined;
  return symbol === undefined
    ? blockedTypescriptExport(exporterPath, exportedName)
    : { targetPath: exporterPath, importedName: symbol.name, symbol };
}

function directTypescriptImportTarget(
  exporterPath: string,
  exportedName: string,
  resolver: TypescriptReExportResolverContext,
  lexical: boolean,
): ResolvedTypescriptImportTarget | undefined {
  if (lexical) {
    const direct = directLexicalModuleExport(exporterPath, exportedName, resolver);
    if (direct !== undefined) return direct;
  }
  if (!lexical && exportedName === "default") {
    const resolvedDefault = resolveDefaultTypescriptExport(exporterPath, resolver);
    if (resolvedDefault !== undefined) return resolvedDefault;
  }
  if (!lexical && fileDefinesTypescriptSymbol(resolver, exporterPath, exportedName)) {
    return { targetPath: exporterPath, importedName: exportedName };
  }
  return undefined;
}

function resolveTypescriptReExportedSymbol(
  exporterPath: string,
  exportedName: string,
  resolver: TypescriptReExportResolverContext,
  seen: ReadonlySet<string> = new Set(),
  depth = 0,
  lexical = false,
): ResolvedTypescriptImportTarget | undefined {
  if (depth > RE_EXPORT_RESOLUTION_DEPTH_LIMIT) {
    return lexical ? blockedTypescriptExport(exporterPath, exportedName) : undefined;
  }
  const key = `${exporterPath}\0${exportedName}`;
  if (seen.has(key)) {
    return lexical ? blockedTypescriptExport(exporterPath, exportedName) : undefined;
  }
  const nextSeen = new Set(seen);
  nextSeen.add(key);
  const direct = directTypescriptImportTarget(exporterPath, exportedName, resolver, lexical);
  if (direct !== undefined) return direct;
  const allReExports = resolver.reExportsByFile.get(exporterPath) ?? [];
  const reExports = lexical
    ? allReExports.filter((binding) => binding.typeOnly !== true)
    : allReExports;
  const request = { exportedName, resolver, seen: nextSeen, depth, lexical };
  const named = resolveNamedTypescriptReExport(reExports, request);
  if (
    named !== undefined ||
    exportedName === "default" ||
    (lexical && reExports.some((binding) => binding.exportedName === exportedName))
  )
    return named;
  return resolveWildcardTypescriptReExport(reExports, request);
}

const NON_FIELD_COMPONENT_NAMES = new Set([
  "string",
  "number",
  "boolean",
  "int",
  "long",
  "double",
  "float",
  "short",
  "byte",
  "char",
  "list",
  "map",
  "set",
  "optional",
]);

function fieldNameFromSerializationAnnotation(text: string): string | undefined {
  const match =
    /\b(?:JsonPropertyName|JsonProperty|SerializedName)\s*\(\s*["']([^"']+)["']/u.exec(text)?.[1] ??
    /\b(?:JsonPropertyName|JsonProperty|SerializedName)\s*\([^)]*\b(?:name|value)\s*=\s*["']([^"']+)["']/u.exec(
      text,
    )?.[1];
  if (match === undefined || match.length === 0 || match === "-") {
    return undefined;
  }
  return match;
}

/**
 * Strips a trailing `= <default value>` assignment (with no top-level comma in the value) from
 * a field/parameter component, mirroring `/=[^,]+$/`. Implemented with plain string operations
 * because that pattern is unanchored at the start: a string with many `=` characters ahead of a
 * comma near the end forces the engine to retry the full trailing scan at every `=` position,
 * giving O(n^2) behavior. The last comma in the text is the only place an unbroken,
 * comma-free `=...` suffix can begin, so the leftmost qualifying `=` is found in one pass.
 */
function stripTrailingCommaFreeAssignment(text: string): string {
  const lastCommaIndex = text.lastIndexOf(",");
  const equalsIndex = text.indexOf("=", lastCommaIndex + 1);
  if (equalsIndex < 0 || equalsIndex === text.length - 1) {
    return text;
  }
  return `${text.slice(0, equalsIndex)} `;
}

function fieldNameFromComponent(component: string): string | undefined {
  const serializedFieldName = fieldNameFromSerializationAnnotation(component);
  if (serializedFieldName !== undefined) {
    return serializedFieldName;
  }
  const cleaned = stripTrailingCommaFreeAssignment(
    component.replace(/@\w+(?:\([^)]*\))?/gu, " "),
  ).trim();
  const kotlinConstructorProperty =
    /^(?:(?:public|private|protected|internal|override)\s+)*(?:val|var)\s+([A-Za-z_$][\w$]*)\??\s*:/u.exec(
      cleaned,
    )?.[1];
  if (kotlinConstructorProperty !== undefined) {
    return kotlinConstructorProperty;
  }
  const tsName = /^([A-Za-z_$][\w$]*)\??\s*:/u.exec(cleaned)?.[1];
  if (tsName !== undefined) {
    return tsName;
  }
  const names = [...cleaned.matchAll(/\b([A-Za-z_$][\w$]*)\b/gu)]
    .map((match) => match[1])
    .filter((name): name is string => name !== undefined);
  const candidate = names.at(-1);
  if (candidate === undefined || NON_FIELD_COMPONENT_NAMES.has(candidate.toLowerCase())) {
    return undefined;
  }
  return candidate;
}

interface FieldComponentSplitState {
  current: string;
  parenDepth: number;
  bracketDepth: number;
  braceDepth: number;
  angleDepth: number;
  quoted: "'" | '"' | undefined;
  escaped: boolean;
}

function appendQuotedFieldCharacter(state: FieldComponentSplitState, character: string): void {
  state.current += character;
  if (state.escaped) {
    state.escaped = false;
  } else if (character === "\\") {
    state.escaped = true;
  } else if (character === state.quoted) {
    state.quoted = undefined;
  }
}

function updateFieldComponentDepth(state: FieldComponentSplitState, character: string): boolean {
  if (character === "(") state.parenDepth += 1;
  else if (character === ")" && state.parenDepth > 0) state.parenDepth -= 1;
  else if (character === "[") state.bracketDepth += 1;
  else if (character === "]" && state.bracketDepth > 0) state.bracketDepth -= 1;
  else if (character === "{") state.braceDepth += 1;
  else if (character === "}" && state.braceDepth > 0) state.braceDepth -= 1;
  else if (character === "<") state.angleDepth += 1;
  else if (character === ">" && state.angleDepth > 0) state.angleDepth -= 1;
  else return false;
  return true;
}

function isTopLevelFieldSeparator(state: FieldComponentSplitState, character: string): boolean {
  return (
    character === "," &&
    state.parenDepth === 0 &&
    state.bracketDepth === 0 &&
    state.braceDepth === 0 &&
    state.angleDepth === 0
  );
}

function splitFieldComponents(text: string): readonly string[] {
  const components: string[] = [];
  const state: FieldComponentSplitState = {
    current: "",
    parenDepth: 0,
    bracketDepth: 0,
    braceDepth: 0,
    angleDepth: 0,
    quoted: undefined,
    escaped: false,
  };
  for (const character of text) {
    if (state.quoted !== undefined) {
      appendQuotedFieldCharacter(state, character);
      continue;
    }
    if (character === "'" || character === '"') {
      state.quoted = character;
    } else if (updateFieldComponentDepth(state, character)) {
      state.current += character;
      continue;
    } else if (isTopLevelFieldSeparator(state, character)) {
      components.push(state.current);
      state.current = "";
      continue;
    }
    state.current += character;
  }
  components.push(state.current);
  return components;
}

function parseFieldList(text: string): readonly string[] {
  const fields = splitFieldComponents(text)
    .map(fieldNameFromComponent)
    .filter((field): field is string => field !== undefined);
  return [...new Set(fields)];
}

function openApiSchemaSymbol(
  file: SourceFile,
  name: string,
  fields: readonly string[],
  lineNo: number,
): CodeSymbol {
  return {
    name,
    kind: "interface",
    scopePath: file.scopePath,
    language: file.language,
    lineRange: lineRange(lineNo),
    fields: [...new Set(fields)],
    parser: "polyglot-regex",
  };
}

function openApiSchemaFields(schema: unknown): readonly string[] {
  if (!isRecord(schema) || !isRecord(schema.properties)) {
    return [];
  }
  return Object.keys(schema.properties);
}

export function openApiComponentSchemas(parsed: unknown): unknown {
  if (!isRecord(parsed)) {
    return undefined;
  }
  if (!isRecord(parsed.components)) {
    return undefined;
  }
  return parsed.components.schemas;
}

function collectOpenApiJsonSchemaSymbols(file: SourceFile): readonly CodeSymbol[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(file.text);
  } catch {
    return [];
  }
  const schemas = openApiComponentSchemas(parsed);
  if (!isRecord(schemas)) {
    return [];
  }
  const symbols: CodeSymbol[] = [];
  for (const [name, schema] of Object.entries(schemas)) {
    const fields = openApiSchemaFields(schema);
    if (fields.length === 0) {
      continue;
    }
    const quotedName = JSON.stringify(name);
    const offset = file.text.indexOf(quotedName);
    symbols.push(openApiSchemaSymbol(file, name, fields, lineNumberAtOffset(file.text, offset)));
  }
  return symbols;
}

interface OpenApiYamlState {
  phase: "root" | "components" | "schemas";
  componentsIndent: number;
  schemasIndent: number;
  currentName: string | undefined;
  currentLine: number;
  currentFields: string[];
  inProperties: boolean;
  propertiesIndent: number;
}

function flushOpenApiYamlSchema(
  file: SourceFile,
  state: OpenApiYamlState,
  symbols: CodeSymbol[],
): void {
  if (state.currentName !== undefined && state.currentFields.length > 0) {
    symbols.push(
      openApiSchemaSymbol(file, state.currentName, state.currentFields, state.currentLine),
    );
  }
  state.currentName = undefined;
  state.currentFields = [];
  state.inProperties = false;
  state.propertiesIndent = -1;
}

function advanceOpenApiComponentsState(
  state: OpenApiYamlState,
  trimmed: string,
  indent: number,
): void {
  if (indent <= state.componentsIndent && !/^components\s*:/u.test(trimmed)) {
    state.phase = "root";
  } else if (/^schemas\s*:\s*$/u.test(trimmed)) {
    state.phase = "schemas";
    state.schemasIndent = indent;
  }
}

function beginOpenApiYamlSchema(
  file: SourceFile,
  state: OpenApiYamlState,
  symbols: CodeSymbol[],
  name: string,
  lineNumber: number,
): void {
  flushOpenApiYamlSchema(file, state, symbols);
  state.currentName = name;
  state.currentLine = lineNumber;
}

function advanceOpenApiSchemasState(
  file: SourceFile,
  state: OpenApiYamlState,
  symbols: CodeSymbol[],
  trimmed: string,
  indent: number,
  lineNumber: number,
): void {
  if (indent <= state.schemasIndent && !/^schemas\s*:/u.test(trimmed)) {
    flushOpenApiYamlSchema(file, state, symbols);
    state.phase = "components";
    return;
  }
  const schemaName = /^([A-Za-z_][\w.-]*)\s*:\s*$/u.exec(trimmed)?.[1];
  if (
    schemaName !== undefined &&
    indent > state.schemasIndent &&
    indent <= state.schemasIndent + 2
  ) {
    beginOpenApiYamlSchema(file, state, symbols, schemaName, lineNumber);
    return;
  }
  if (state.currentName === undefined) return;
  if (/^properties\s*:\s*$/u.test(trimmed)) {
    state.inProperties = true;
    state.propertiesIndent = indent;
    return;
  }
  if (state.inProperties && indent <= state.propertiesIndent) state.inProperties = false;
  if (!state.inProperties) return;
  const fieldName = /^([A-Za-z_][\w-]*)\s*:/u.exec(trimmed)?.[1];
  if (fieldName !== undefined) state.currentFields.push(fieldName);
}

function advanceOpenApiYamlState(
  file: SourceFile,
  state: OpenApiYamlState,
  symbols: CodeSymbol[],
  line: string,
  lineNumber: number,
): void {
  const trimmed = line.trim();
  if (trimmed.length === 0 || trimmed.startsWith("#")) return;
  const indent = line.length - line.trimStart().length;
  if (state.phase === "root") {
    if (/^components\s*:\s*$/u.test(trimmed)) {
      state.phase = "components";
      state.componentsIndent = indent;
    }
    return;
  }
  if (state.phase === "components") {
    advanceOpenApiComponentsState(state, trimmed, indent);
    return;
  }
  advanceOpenApiSchemasState(file, state, symbols, trimmed, indent, lineNumber);
}

function collectOpenApiYamlSchemaSymbols(file: SourceFile): readonly CodeSymbol[] {
  const symbols: CodeSymbol[] = [];
  const lines = file.text.split(/\r?\n/u);
  const state: OpenApiYamlState = {
    phase: "root",
    componentsIndent: -1,
    schemasIndent: -1,
    currentName: undefined,
    currentLine: 1,
    currentFields: [],
    inProperties: false,
    propertiesIndent: -1,
  };
  lines.forEach((line, index) => {
    advanceOpenApiYamlState(file, state, symbols, line, index + 1);
  });
  flushOpenApiYamlSchema(file, state, symbols);
  return symbols;
}

function collectOpenApiSchemaSymbols(file: SourceFile): readonly CodeSymbol[] {
  return extension(file.scopePath) === "json"
    ? collectOpenApiJsonSchemaSymbols(file)
    : collectOpenApiYamlSchemaSymbols(file);
}

function outerParenthesizedText(text: string): string | undefined {
  let start = -1;
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const character = text[i];
    if (character === "(") {
      if (start < 0) {
        start = i;
      }
      depth += 1;
    } else if (character === ")" && start >= 0) {
      depth -= 1;
      if (depth === 0) {
        return text.slice(start + 1, i);
      }
    }
  }
  return undefined;
}

function collectRecordFields(lines: readonly string[], startIndex: number): readonly string[] {
  const text: string[] = [];
  for (let i = startIndex; i < Math.min(lines.length, startIndex + 40); i += 1) {
    text.push(lines[i] ?? "");
    const fieldsText = outerParenthesizedText(text.join("\n"));
    if (fieldsText !== undefined) {
      return parseFieldList(fieldsText);
    }
  }
  return [];
}

function symbolLineHasConstructorFields(kind: CodeSymbolKind, line: string): boolean {
  return (
    /\b(?:(?:data|public|private|protected|internal|abstract|final|sealed|open)\s+)*class\s+[A-Za-z_$][\w$]*\s*\(/u.test(
      line,
    ) ||
    (kind === "record" && /\brecord\s+(?:class\s+|struct\s+)?[A-Za-z_$][\w$]*\s*\(/u.test(line))
  );
}

function fieldNameFromGoStructTag(tagText: string | undefined): string | undefined {
  const tagName = /\bjson:"([^"]*)"/u
    .exec(tagText ?? "")?.[1]
    ?.split(",")
    .at(0)
    ?.trim();
  if (tagName === undefined || tagName.length === 0 || tagName === "-") {
    return undefined;
  }
  return tagName;
}

function stripBracketSegments(line: string): string {
  let depth = 0;
  let output = "";
  for (const character of line) {
    if (character === "[") {
      depth += 1;
      if (depth === 1) output += " ";
    } else if (character === "]" && depth > 0) {
      depth -= 1;
    } else if (depth === 0) {
      output += character;
    }
  }
  return output;
}

function javaLikeFieldName(line: string): string | undefined {
  const assignment = line.indexOf("=");
  const terminator = line.indexOf(";");
  let end = Math.min(assignment, terminator);
  if (assignment < 0) end = terminator;
  if (terminator < 0) end = assignment;
  if (end < 0) return undefined;
  const prefix = line.slice(0, end).trim();
  if (prefix.includes(":")) return undefined;
  const tokens = prefix.split(/\s+/u);
  if (tokens.length < 2) return undefined;
  const candidate = tokens.at(-1);
  return candidate !== undefined && /^[A-Za-z_$][\w$]*$/u.test(candidate) ? candidate : undefined;
}

// Modifier keywords a C#-like property declaration may repeat any number of times before its
// type (e.g. "public required string Name {"). Used by csharpPropertyFieldName below instead of
// folding the list into the property regex's own `(?:(?:mod1|mod2|...)\s+)*` prefix: a repeated
// alternation of this many branches is exactly the shape SonarCloud S5843 flags as too complex —
// nesting a 12-branch disjunction inside an unbounded repetition. A Set lookup carries the same
// keyword list with none of that regex-structural cost.
const CSHARP_PROPERTY_MODIFIERS = new Set([
  "public",
  "private",
  "protected",
  "internal",
  "required",
  "static",
  "readonly",
  "virtual",
  "override",
  "sealed",
  "abstract",
  "new",
]);

// Matches a single leading `identifier` + mandatory trailing whitespace — used to peel one token
// at a time off the front of a declaration line so each can be checked against
// CSHARP_PROPERTY_MODIFIERS in plain code rather than via a repeated regex alternation.
const LEADING_IDENTIFIER_RE = /^([A-Za-z_$][\w$]*)\s+/u;

// The type-expression run is bounded: its character class includes a literal space (to allow
// multi-token generics like "Dictionary<string, string>"), which otherwise overlaps with the
// mandatory `\s+` before the property name and lets the engine re-split a long run of trailing
// spaces in O(n) different ways, giving O(n^2) backtracking. 1000 characters is far past even
// deeply-nested real-world generic type expressions, so no legitimate declaration can be affected
// by the cutoff. This is unchanged from before the S5843 fix — only the modifier-prefix matching
// (now in csharpPropertyFieldName) moved out of this regex.
const CSHARP_PROPERTY_RE = /^[A-Za-z_$][\w$<>, ?.[\]]{1,1000}\s+([A-Za-z_$][\w$]*)\s*\{/u;

// Extracts a C#-like property name ("public required string Name {" -> "Name"). Splits what used
// to be one regex (repeated modifier alternation + type + name + brace) into: (1) a plain-code
// scan that peels off as many leading CSHARP_PROPERTY_MODIFIERS tokens as it can find, and (2) the
// fixed CSHARP_PROPERTY_RE applied to what's left. Because the original regex's modifier-prefix
// repetition could backtrack — giving back a token it first matched as a modifier and letting
// CSHARP_PROPERTY_RE reinterpret it as the type when nothing else parses (e.g. a stray "static Foo
// {" with no explicit type) — the loop below tries stripping every prefix length from "all
// detected modifier tokens" down to "none", in that order, and returns on the first length whose
// remainder matches. That reproduces the regex engine's own backtracking order exactly, so the
// result is identical to the original single-regex match for every input.
function csharpPropertyFieldName(line: string): string | undefined {
  const leadingWhitespace = /^\s*/u.exec(line)?.[0].length ?? 0;
  const body = line.slice(leadingWhitespace);
  const modifierChunks: string[] = [];
  let rest = body;
  for (;;) {
    const tokenMatch = LEADING_IDENTIFIER_RE.exec(rest);
    const token = tokenMatch?.[1];
    if (tokenMatch === null || token === undefined || !CSHARP_PROPERTY_MODIFIERS.has(token)) {
      break;
    }
    modifierChunks.push(tokenMatch[0]);
    rest = rest.slice(tokenMatch[0].length);
  }
  for (let keep = modifierChunks.length; keep >= 0; keep -= 1) {
    const consumedLength = modifierChunks.slice(0, keep).join("").length;
    const match = CSHARP_PROPERTY_RE.exec(body.slice(consumedLength));
    if (match?.[1] !== undefined) {
      return match[1];
    }
  }
  return undefined;
}

function declarationFieldNames(
  line: string,
  language: CodeLanguage,
  insideBlock: boolean,
): readonly string[] {
  const withoutAnnotations = line.replace(/@\w+(?:\([^()\r\n]*\))?/gu, " ");
  const declarationLine = stripBracketSegments(withoutAnnotations);
  const names = [
    /^\s*(?:readonly\s+)?([A-Za-z_$][\w$]*)\??\s*[:;]/u.exec(declarationLine)?.[1],
    javaLikeFieldName(declarationLine),
    /^\s*(?:(?:public|private|protected|internal|override|lateinit)\s+)*(?:val|var)\s+([A-Za-z_$][\w$]*)\??\s*[:=]/u.exec(
      declarationLine,
    )?.[1],
    csharpPropertyFieldName(declarationLine),
  ].filter((name): name is string => name !== undefined);
  if (language !== "go" || !insideBlock) return names;
  const goStructField = /^\s*([A-Za-z_]\w*)\s+[^\s`{]+(?:\s+`([^`]*)`)?/u.exec(line);
  const goName = fieldNameFromGoStructTag(goStructField?.[2]) ?? goStructField?.[1];
  return goName === undefined || NON_FIELD_COMPONENT_NAMES.has(goName.toLowerCase())
    ? names
    : [...names, goName];
}

function collectBlockFields(
  lines: readonly string[],
  startIndex: number,
  language: CodeLanguage,
): readonly string[] {
  const fields: string[] = [];
  let pendingSerializedFieldName: string | undefined;
  for (let i = startIndex; i < Math.min(lines.length, startIndex + 80); i += 1) {
    const line = lines[i] ?? "";
    if (i > startIndex && /^\s*\}/u.test(line)) break;
    const serializedFieldName = fieldNameFromSerializationAnnotation(line);
    if (serializedFieldName !== undefined) pendingSerializedFieldName = serializedFieldName;
    const names = declarationFieldNames(line, language, i > startIndex);
    for (const fieldName of names) {
      fields.push(pendingSerializedFieldName ?? fieldName);
      pendingSerializedFieldName = undefined;
    }
    if (names.length === 0 && serializedFieldName === undefined && line.trim().length > 0) {
      pendingSerializedFieldName = undefined;
    }
  }
  return [...new Set(fields)];
}

function collectSymbols(file: SourceFile): readonly CodeSymbol[] {
  if (file.language === "openapi") {
    return collectOpenApiSchemaSymbols(file);
  }
  if (file.syntaxTree !== undefined) {
    return collectTypescriptSymbols(file);
  }
  const symbols: CodeSymbol[] = [];
  const lines = file.text.split(/\r?\n/u);
  lines.forEach((line, index) => {
    const lineNo = index + 1;
    const definitions: readonly (readonly [RegExp, CodeSymbolKind])[] = [
      [/\b(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\b/u, "function"],
      [/\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/u, "constant"],
      [/\b(?:export\s+)?class\s+([A-Za-z_$][\w$]*)\b/u, "class"],
      [/\b(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)\b/u, "interface"],
      [/\b(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\b/u, "type"],
      [/\b(?:export\s+)?enum\s+([A-Za-z_$][\w$]*)\b/u, "enum"],
      [/\bclass\s+([A-Za-z_$][\w$]*)\b\s*(?:\(([^)]*)\))?/u, "class"],
      [/\b(?:public\s+|private\s+|protected\s+)*interface\s+([A-Za-z_$][\w$]*)\b/u, "interface"],
      [/\brecord\s+(?:class\s+|struct\s+)?([A-Za-z_$][\w$]*)\s*(?:\(([^)]*)\))?/u, "record"],
      [/\b(?:public\s+|private\s+|protected\s+)*enum\s+([A-Za-z_$][\w$]*)\b/u, "enum"],
      [/\bfun\s+([A-Za-z_$][\w$]*)\s*\(/u, "function"],
      [/\bdef\s+([A-Za-z_$][\w$]*)\s*\(/u, "function"],
      [/\bclass\s+([A-Za-z_$][\w$]*)\s*[(:]?/u, "class"],
      [/\bfunc\s+(?:\([^)]+\)\s*)?([A-Za-z_$][\w$]*)\s*\(/u, "function"],
      [/\btype\s+([A-Za-z_$][\w$]*)\s+(?:struct|interface)\b/u, "struct"],
      [/\bfn\s+([A-Za-z_$][\w$]*)\s*\(/u, "function"],
      [/\b(?:struct|trait)\s+([A-Za-z_$][\w$]*)\b/u, "struct"],
    ];
    for (const [pattern, kind] of definitions) {
      const match = pattern.exec(line);
      const name = match?.[1];
      if (name === undefined) {
        continue;
      }
      const recordFieldText = match?.[2];
      let recordFields: readonly string[];
      if (kind === "record" || symbolLineHasConstructorFields(kind, line)) {
        recordFields = collectRecordFields(lines, index);
      } else if (recordFieldText === undefined) {
        recordFields = [];
      } else {
        recordFields = parseFieldList(recordFieldText);
      }
      symbols.push({
        name,
        kind,
        scopePath: file.scopePath,
        language: file.language,
        lineRange: lineRange(lineNo),
        fields:
          recordFields.length > 0 ? recordFields : collectBlockFields(lines, index, file.language),
        parser: "polyglot-regex",
      });
      break;
    }
  });
  return symbols;
}

function collectTypescriptFields(node: ts.Node): readonly string[] {
  const fields: string[] = [];
  const pushMemberName = (member: ts.ClassElement | ts.TypeElement): void => {
    const name =
      typeScriptCompiler().isPropertyDeclaration(member) ||
      typeScriptCompiler().isPropertySignature(member)
        ? declarationNameText(member.name)
        : undefined;
    if (name !== undefined) {
      fields.push(name);
    }
  };
  if (
    typeScriptCompiler().isInterfaceDeclaration(node) ||
    typeScriptCompiler().isClassDeclaration(node)
  ) {
    for (const member of node.members) {
      pushMemberName(member);
    }
  } else if (
    typeScriptCompiler().isTypeAliasDeclaration(node) &&
    typeScriptCompiler().isTypeLiteralNode(node.type)
  ) {
    for (const member of node.type.members) {
      pushMemberName(member);
    }
  }
  return [...new Set(fields)];
}

function isTopLevelExportedConstant(node: ts.Node): boolean {
  const compiler = typeScriptCompiler();
  if (!compiler.isVariableDeclaration(node)) return false;
  const declarations = node.parent;
  const statement = declarations.parent;
  return (
    compiler.isVariableDeclarationList(declarations) &&
    (declarations.flags & compiler.NodeFlags.Const) !== 0 &&
    compiler.isVariableStatement(statement) &&
    compiler.isSourceFile(statement.parent) &&
    hasExportModifier(statement)
  );
}

function collectTypescriptSymbols(file: SourceFile): readonly CodeSymbol[] {
  const sourceFile = file.syntaxTree;
  if (sourceFile === undefined) {
    return [];
  }
  const symbols: CodeSymbol[] = [];
  const emit = (
    node: ts.Node,
    name: string | undefined,
    kind: CodeSymbolKind,
    fields: readonly string[] = [],
  ): void => {
    if (name === undefined) {
      return;
    }
    symbols.push({
      name,
      kind,
      scopePath: file.scopePath,
      language: file.language,
      lineRange: nodeLineRange(sourceFile, node),
      declarationSpan: nodeSourceSpan(sourceFile, node),
      ...(isTopLevelExportedConstant(node) ? { topLevelExport: true } : {}),
      fields,
      parser: "typescript-compiler-ast",
    });
  };
  const visit = (node: ts.Node): void => {
    if (typeScriptCompiler().isFunctionDeclaration(node)) {
      emit(
        node,
        declarationNameText(node.name) ?? (hasDefaultModifier(node) ? "default" : undefined),
        "function",
      );
    } else if (typeScriptCompiler().isMethodDeclaration(node)) {
      emit(node, declarationNameText(node.name), "method");
    } else if (typeScriptCompiler().isClassDeclaration(node)) {
      emit(
        node,
        declarationNameText(node.name) ?? (hasDefaultModifier(node) ? "default" : undefined),
        "class",
        collectTypescriptFields(node),
      );
    } else if (typeScriptCompiler().isInterfaceDeclaration(node)) {
      emit(node, declarationNameText(node.name), "interface", collectTypescriptFields(node));
    } else if (typeScriptCompiler().isTypeAliasDeclaration(node)) {
      emit(node, declarationNameText(node.name), "type", collectTypescriptFields(node));
    } else if (typeScriptCompiler().isEnumDeclaration(node)) {
      emit(node, declarationNameText(node.name), "enum");
    } else if (typeScriptCompiler().isModuleDeclaration(node)) {
      emit(node, declarationNameText(node.name), "module");
    } else if (typeScriptCompiler().isVariableDeclaration(node) && node.initializer !== undefined) {
      emit(node, declarationNameText(node.name), "constant");
    } else if (
      typeScriptCompiler().isExportAssignment(node) &&
      !node.isExportEquals &&
      !typeScriptCompiler().isIdentifier(node.expression)
    ) {
      emit(node, "default", "constant");
    }
    typeScriptCompiler().forEachChild(node, visit);
  };
  visit(sourceFile);
  return symbols;
}

function collectCalls(
  files: readonly SourceFile[],
  symbols: readonly CodeSymbol[],
  imports: readonly CodeImportEdge[],
  importBindings: readonly CodeImportBinding[],
): readonly CodeCallEdge[] {
  const byName = new Map<string, CodeSymbol[]>();
  for (const symbol of symbols) {
    const key = symbol.name.toLowerCase();
    byName.set(key, [...(byName.get(key) ?? []), symbol]);
  }
  const importsByFile = new Map<string, CodeImportEdge[]>();
  for (const edge of imports) {
    if (edge.kind !== "import" || edge.targetPath === undefined) {
      continue;
    }
    importsByFile.set(edge.importerPath, [...(importsByFile.get(edge.importerPath) ?? []), edge]);
  }
  const bindingsByFile = groupImportBindingsByFile(importBindings);
  const calls: CodeCallEdge[] = [];
  for (const file of files) {
    const fileBindings = bindingsByFile.get(file.scopePath) ?? [];
    if (file.syntaxTree !== undefined) {
      calls.push(
        ...collectTypescriptCalls(
          file,
          byName,
          importsByFile.get(file.scopePath) ?? [],
          fileBindings,
        ),
      );
      continue;
    }
    const lines = polyglotIdentifierScanLines(file);
    lines.forEach((line, index) => {
      for (const match of line.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/gu)) {
        const name = match[1];
        if (name === undefined || IGNORED_CALL_NAMES.has(name.toLowerCase())) {
          continue;
        }
        const resolved = resolveCallTarget(
          file.scopePath,
          name,
          byName,
          importsByFile.get(file.scopePath) ?? [],
          fileBindings,
        );
        if (resolved === undefined) {
          continue;
        }
        calls.push({
          callerPath: file.scopePath,
          callerLine: index + 1,
          calleeName: name,
          targetName: resolved.symbol.name,
          targetPath: resolved.symbol.scopePath,
          targetLineRange: resolved.symbol.lineRange,
          confidence: resolved.confidence,
          parser: "polyglot-regex",
        });
      }
    });
  }
  return calls;
}

function stripQuotedLiterals(line: string): string {
  return line.replace(/(["'`])(?:\\.|(?!\1)[^\\])*\1/gu, (match) => " ".repeat(match.length));
}

function stripLineComment(line: string, language: CodeLanguage): string {
  const markers = language === "python" || language === "ruby" ? ["#"] : ["//", "#"];
  let end = line.length;
  for (const marker of markers) {
    const at = line.indexOf(marker);
    if (at >= 0) {
      end = Math.min(end, at);
    }
  }
  return line.slice(0, end);
}

function resumeDelimitedComment(
  line: string,
  index: number,
  delimiter: string,
): number | undefined {
  const end = line.indexOf(delimiter, index);
  return end < 0 ? undefined : end + delimiter.length;
}

interface CommentStart {
  readonly index: number;
  readonly kind: "block" | "python-triple";
}

function nextBlockOrDocstringStart(
  line: string,
  index: number,
  language: CodeLanguage,
): CommentStart | undefined {
  const blockStart = line.indexOf("/*", index);
  const tripleStart =
    language === "python"
      ? [line.indexOf('"""', index), line.indexOf("'''", index)]
          .filter((value) => value >= 0)
          .sort((a, b) => a - b)[0]
      : undefined;
  if (blockStart < 0 && tripleStart === undefined) return undefined;
  if (blockStart < 0) return { index: tripleStart ?? -1, kind: "python-triple" };
  return tripleStart === undefined || blockStart <= tripleStart
    ? { index: blockStart, kind: "block" }
    : { index: tripleStart, kind: "python-triple" };
}

interface StripCommentStep {
  readonly text: string;
  readonly nextIndex?: number | undefined;
}

function resumeActiveCommentStep(
  line: string,
  index: number,
  state: { inBlockComment: boolean; inPythonTripleQuote: string | undefined },
): StripCommentStep | undefined {
  if (state.inBlockComment) {
    const nextIndex = resumeDelimitedComment(line, index, "*/");
    if (nextIndex === undefined) return { text: "" };
    state.inBlockComment = false;
    return { text: "", nextIndex };
  }
  if (state.inPythonTripleQuote === undefined) return undefined;
  const nextIndex = resumeDelimitedComment(line, index, state.inPythonTripleQuote);
  if (nextIndex === undefined) return { text: "" };
  state.inPythonTripleQuote = undefined;
  return { text: "", nextIndex };
}

function stripNewBlockCommentStep(
  line: string,
  start: number,
  prefix: string,
  state: { inBlockComment: boolean },
): StripCommentStep {
  const nextIndex = resumeDelimitedComment(line, start + 2, "*/");
  if (nextIndex !== undefined) return { text: prefix, nextIndex };
  state.inBlockComment = true;
  return { text: prefix };
}

function stripNewTripleQuoteStep(
  line: string,
  start: number,
  prefix: string,
  state: { inPythonTripleQuote: string | undefined },
): StripCommentStep {
  const quote = line.slice(start, start + 3);
  const nextIndex = resumeDelimitedComment(line, start + 3, quote);
  if (nextIndex !== undefined) return { text: prefix, nextIndex };
  state.inPythonTripleQuote = quote;
  return { text: prefix };
}

function stripCommentStep(
  line: string,
  index: number,
  state: { inBlockComment: boolean; inPythonTripleQuote: string | undefined },
  language: CodeLanguage,
): StripCommentStep {
  const active = resumeActiveCommentStep(line, index, state);
  if (active !== undefined) return active;
  const start = nextBlockOrDocstringStart(line, index, language);
  if (start === undefined) return { text: line.slice(index) };
  const prefix = line.slice(index, start.index);
  return start.kind === "block"
    ? stripNewBlockCommentStep(line, start.index, prefix, state)
    : stripNewTripleQuoteStep(line, start.index, prefix, state);
}

function stripBlockCommentsFromLine(
  line: string,
  state: { inBlockComment: boolean; inPythonTripleQuote: string | undefined },
  language: CodeLanguage,
): string {
  let output = "";
  let index = 0;
  while (index < line.length) {
    const step = stripCommentStep(line, index, state, language);
    output += step.text;
    if (step.nextIndex === undefined) return output;
    index = step.nextIndex;
  }
  return output;
}

function polyglotIdentifierScanLines(file: SourceFile): readonly string[] {
  const state: { inBlockComment: boolean; inPythonTripleQuote: string | undefined } = {
    inBlockComment: false,
    inPythonTripleQuote: undefined,
  };
  return file.text.split(/\r?\n/u).map((line) => {
    const noBlockComments = stripBlockCommentsFromLine(line, state, file.language);
    return stripLineComment(stripQuotedLiterals(noBlockComments), file.language);
  });
}

interface EndpointScanText {
  readonly text: string;
  readonly lines: readonly string[];
  readonly lineOffsets: readonly number[];
  readonly isCodeAt: (offset: number) => boolean;
}

function lineCommentMarkerAt(
  text: string,
  index: number,
  language: CodeLanguage,
): string | undefined {
  if (text.startsWith("//", index) && language !== "python" && language !== "ruby") {
    return "//";
  }
  if (text[index] === "#") {
    return "#";
  }
  return undefined;
}

interface EndpointMaskState {
  readonly chars: string[];
  readonly codeMask: Uint8Array;
  index: number;
  stringDelimiter: "'" | '"' | "`" | undefined;
  escaped: boolean;
  inBlockComment: boolean;
  pythonTripleQuote: string | undefined;
}

function maskEndpointIndex(state: EndpointMaskState, index: number): void {
  if (state.chars[index] !== "\n" && state.chars[index] !== "\r") {
    state.chars[index] = " ";
  }
  state.codeMask[index] = 0;
}

function advanceEndpointBlockComment(text: string, state: EndpointMaskState): boolean {
  if (!state.inBlockComment) return false;
  if (text.startsWith("*/", state.index)) {
    maskEndpointIndex(state, state.index);
    maskEndpointIndex(state, state.index + 1);
    state.index += 2;
    state.inBlockComment = false;
  } else {
    maskEndpointIndex(state, state.index);
    state.index += 1;
  }
  return true;
}

function advanceEndpointTripleQuote(text: string, state: EndpointMaskState): boolean {
  const quote = state.pythonTripleQuote;
  if (quote === undefined) return false;
  if (text.startsWith(quote, state.index)) {
    for (let offset = 0; offset < quote.length; offset += 1) {
      maskEndpointIndex(state, state.index + offset);
    }
    state.index += quote.length;
    state.pythonTripleQuote = undefined;
  } else {
    maskEndpointIndex(state, state.index);
    state.index += 1;
  }
  return true;
}

function advanceEndpointString(text: string, state: EndpointMaskState): boolean {
  const delimiter = state.stringDelimiter;
  if (delimiter === undefined) return false;
  state.codeMask[state.index] = 0;
  const character = text[state.index];
  if (state.escaped) state.escaped = false;
  else if (character === "\\") state.escaped = true;
  else if (character === delimiter) state.stringDelimiter = undefined;
  else if (delimiter !== "`" && (character === "\n" || character === "\r")) {
    state.stringDelimiter = undefined;
  }
  state.index += 1;
  return true;
}

function startEndpointTripleQuote(
  text: string,
  language: CodeLanguage,
  state: EndpointMaskState,
): boolean {
  if (
    language !== "python" ||
    (!text.startsWith('"""', state.index) && !text.startsWith("'''", state.index))
  ) {
    return false;
  }
  state.pythonTripleQuote = text.slice(state.index, state.index + 3);
  for (let offset = 0; offset < 3; offset += 1) {
    maskEndpointIndex(state, state.index + offset);
  }
  state.index += 3;
  return true;
}

function startEndpointBlockComment(text: string, state: EndpointMaskState): boolean {
  if (!text.startsWith("/*", state.index)) return false;
  maskEndpointIndex(state, state.index);
  maskEndpointIndex(state, state.index + 1);
  state.index += 2;
  state.inBlockComment = true;
  return true;
}

function maskEndpointLineComment(
  text: string,
  language: CodeLanguage,
  state: EndpointMaskState,
): boolean {
  if (lineCommentMarkerAt(text, state.index, language) === undefined) return false;
  while (state.index < text.length && text[state.index] !== "\n" && text[state.index] !== "\r") {
    maskEndpointIndex(state, state.index);
    state.index += 1;
  }
  return true;
}

function startEndpointString(text: string, state: EndpointMaskState): void {
  const character = text[state.index];
  if (character === "'" || character === '"' || character === "`") {
    state.stringDelimiter = character;
    state.escaped = false;
    state.codeMask[state.index] = 0;
  }
  state.index += 1;
}

function advanceEndpointMask(text: string, language: CodeLanguage, state: EndpointMaskState): void {
  if (advanceEndpointBlockComment(text, state)) return;
  if (advanceEndpointTripleQuote(text, state)) return;
  if (advanceEndpointString(text, state)) return;
  if (startEndpointTripleQuote(text, language, state)) return;
  if (startEndpointBlockComment(text, state)) return;
  if (maskEndpointLineComment(text, language, state)) return;
  startEndpointString(text, state);
}

function maskEndpointCommentOrDocstringText(
  text: string,
  language: CodeLanguage,
): EndpointScanText {
  const chars = text.split("");
  const codeMask = new Uint8Array(text.length);
  codeMask.fill(1);
  const state: EndpointMaskState = {
    chars,
    codeMask,
    index: 0,
    stringDelimiter: undefined,
    escaped: false,
    inBlockComment: false,
    pythonTripleQuote: undefined,
  };
  while (state.index < text.length) {
    advanceEndpointMask(text, language, state);
  }

  const lineOffsets: number[] = [0];
  for (let offset = 0; offset < text.length; offset += 1) {
    if (text[offset] === "\n") {
      lineOffsets.push(offset + 1);
    }
  }
  const maskedText = chars.join("");
  return {
    text: maskedText,
    lines: maskedText.split(/\r?\n/u),
    lineOffsets,
    isCodeAt: (offset: number): boolean => codeMask[offset] === 1,
  };
}

function matchStartsInCode(
  scan: EndpointScanText,
  match: Pick<RegExpMatchArray, "index">,
): boolean {
  return match.index !== undefined && scan.isCodeAt(match.index);
}

function firstCodeMatch(
  line: string,
  pattern: RegExp,
  scan: EndpointScanText,
  lineOffset: number,
): RegExpExecArray | undefined {
  const match = pattern.exec(line);
  if (match === null || !scan.isCodeAt(lineOffset + match.index)) {
    return undefined;
  }
  return match;
}

function groupImportBindingsByFile(
  importBindings: readonly CodeImportBinding[],
): ReadonlyMap<string, readonly CodeImportBinding[]> {
  const byFile = new Map<string, CodeImportBinding[]>();
  for (const binding of importBindings) {
    byFile.set(binding.importerPath, [...(byFile.get(binding.importerPath) ?? []), binding]);
  }
  return byFile;
}

function resolveImportedSymbolTarget(
  referenceName: string,
  byName: ReadonlyMap<string, readonly CodeSymbol[]>,
  importBindings: readonly CodeImportBinding[],
): CodeSymbol | undefined {
  const binding = importBindings.find((candidate) => candidate.localName === referenceName);
  if (binding === undefined) {
    return undefined;
  }
  return (byName.get(binding.importedName.toLowerCase()) ?? []).find(
    (symbol) => symbol.scopePath === binding.targetPath && symbol.name === binding.importedName,
  );
}

function resolveCallTarget(
  callerPath: string,
  calleeName: string,
  byName: ReadonlyMap<string, readonly CodeSymbol[]>,
  imports: readonly CodeImportEdge[],
  importBindings: readonly CodeImportBinding[],
): { readonly symbol: CodeSymbol; readonly confidence: "resolved" | "heuristic" } | undefined {
  const importedSymbol = resolveImportedSymbolTarget(calleeName, byName, importBindings);
  if (importedSymbol !== undefined) {
    return { symbol: importedSymbol, confidence: "resolved" };
  }
  const candidates = byName.get(calleeName.toLowerCase()) ?? [];
  const importedTargets = new Set(imports.map((edge) => edge.targetPath).filter(isString));
  const imported = candidates.find((candidate) => importedTargets.has(candidate.scopePath));
  const target =
    imported ?? candidates.find((candidate) => candidate.scopePath !== callerPath) ?? candidates[0];
  if (target === undefined) {
    return undefined;
  }
  return {
    symbol: target,
    confidence: target.name === calleeName ? "resolved" : "heuristic",
  };
}

function calleeNameFromExpression(expression: ts.Expression): string | undefined {
  if (typeScriptCompiler().isIdentifier(expression)) {
    return expression.text;
  }
  if (typeScriptCompiler().isPropertyAccessExpression(expression)) {
    return expression.name.text;
  }
  return undefined;
}

function transparentReturnedExpression(node: ts.Node): boolean {
  const compiler = typeScriptCompiler();
  return (
    compiler.isAwaitExpression(node) ||
    compiler.isParenthesizedExpression(node) ||
    compiler.isAsExpression(node) ||
    compiler.isTypeAssertionExpression(node) ||
    compiler.isNonNullExpression(node) ||
    compiler.isSatisfiesExpression(node)
  );
}

/** AST node identity; the operands are positions of unrelated declared node kinds. */
function sameNode(left: ts.Node | undefined, right: ts.Node): boolean {
  return left === right;
}

function callReturnsOwnValue(node: ts.CallExpression): boolean {
  let expression: ts.Node = node;
  while (transparentReturnedExpression(expression.parent)) expression = expression.parent;
  const parent = expression.parent;
  return (
    (typeScriptCompiler().isReturnStatement(parent) && sameNode(parent.expression, expression)) ||
    (typeScriptCompiler().isArrowFunction(parent) && parent.body === expression)
  );
}

function callIsDirectlyAwaited(node: ts.CallExpression): boolean {
  let expression: ts.Node = node;
  while (transparentReturnedExpression(expression.parent)) {
    if (typeScriptCompiler().isAwaitExpression(expression.parent)) return true;
    expression = expression.parent;
  }
  return false;
}

function nodeSourceSpan(
  source: ts.SourceFile,
  node: ts.Node,
): NonNullable<CodeCallEdge["callerSpan"]> {
  const start = source.getLineAndCharacterOfPosition(node.getStart(source));
  const end = source.getLineAndCharacterOfPosition(node.getEnd());
  return { startColumn: start.character, endLine: end.line + 1, endColumn: end.character };
}

type CallBindingScopes = ReadonlyMap<ts.Node, ReadonlyMap<string, readonly ts.Node[]>>;

function callBindingScope(node: ts.Node, functionScoped = false): ts.Node | undefined {
  let current = node;
  while (!typeScriptCompiler().isSourceFile(current)) {
    if (typeScriptCompiler().isFunctionLike(current)) return current;
    if (
      !functionScoped &&
      (typeScriptCompiler().isBlock(current) ||
        typeScriptCompiler().isCatchClause(current) ||
        typeScriptCompiler().isForStatement(current) ||
        typeScriptCompiler().isForInStatement(current) ||
        typeScriptCompiler().isForOfStatement(current))
    )
      return current;
    current = current.parent;
  }
  return current;
}

function callBindingNames(name: ts.BindingName): readonly string[] {
  if (typeScriptCompiler().isIdentifier(name)) return [name.text];
  return name.elements.flatMap((element) =>
    typeScriptCompiler().isBindingElement(element) ? callBindingNames(element.name) : [],
  );
}

function declarationCallBinding(
  node: ts.Node,
): { readonly scope: ts.Node; readonly names: readonly string[] } | undefined {
  const compiler = typeScriptCompiler();
  if (compiler.isFunctionExpression(node) || compiler.isClassExpression(node)) {
    return node.name === undefined ? undefined : { scope: node, names: [node.name.text] };
  }
  if (compiler.isFunctionDeclaration(node) || compiler.isClassDeclaration(node)) {
    const scope = callBindingScope(node.parent);
    return scope === undefined || node.name === undefined
      ? undefined
      : { scope, names: [node.name.text] };
  }
  if (compiler.isParameter(node)) return { scope: node.parent, names: callBindingNames(node.name) };
  if (!compiler.isVariableDeclaration(node)) return undefined;
  const isVar =
    compiler.isVariableDeclarationList(node.parent) &&
    (node.parent.flags & compiler.NodeFlags.BlockScoped) === 0;
  const scope = callBindingScope(node.parent, isVar);
  return scope === undefined ? undefined : { scope, names: callBindingNames(node.name) };
}

function collectCallBindingScopes(source: ts.SourceFile): CallBindingScopes {
  const scopes = new Map<ts.Node, Map<string, ts.Node[]>>();
  const visit = (node: ts.Node): void => {
    const binding = declarationCallBinding(node);
    if (binding !== undefined) {
      const names = scopes.get(binding.scope) ?? new Map<string, ts.Node[]>();
      for (const name of binding.names) names.set(name, [...(names.get(name) ?? []), node]);
      scopes.set(binding.scope, names);
    }
    typeScriptCompiler().forEachChild(node, visit);
  };
  visit(source);
  return scopes;
}

function visibleCallBinding(
  reference: ts.Node,
  name: string,
  scopes: CallBindingScopes,
): readonly ts.Node[] | undefined {
  let node = reference.parent;
  for (;;) {
    const binding = scopes.get(node)?.get(name);
    if (binding !== undefined) return binding;
    if (typeScriptCompiler().isSourceFile(node)) return undefined;
    node = node.parent;
  }
}

function certifiedIdentifierTarget(
  file: SourceFile,
  identifier: ts.Identifier,
  scopes: CallBindingScopes,
  byName: ReadonlyMap<string, readonly CodeSymbol[]>,
  importBindings: readonly CodeImportBinding[],
): CodeSymbol | undefined {
  const name = identifier.text;
  const binding = visibleCallBinding(identifier, name, scopes);
  if (binding === undefined) {
    const imports = importBindings.filter((candidate) => candidate.localName === name);
    const imported = imports.length === 1 ? imports[0]?.lexicalTarget : undefined;
    return imported?.parser === "typescript-compiler-ast" && imported.declarationSpan !== undefined
      ? imported
      : undefined;
  }
  const declaration = binding.length === 1 ? binding[0] : undefined;
  if (
    declaration === undefined ||
    !typeScriptCompiler().isFunctionDeclaration(declaration) ||
    file.syntaxTree === undefined
  )
    return undefined;
  const range = nodeLineRange(file.syntaxTree, declaration);
  const span = nodeSourceSpan(file.syntaxTree, declaration);
  return (byName.get(name.toLowerCase()) ?? []).find(
    (symbol) =>
      symbol.parser === "typescript-compiler-ast" &&
      symbol.name === name &&
      symbol.scopePath === file.scopePath &&
      sameLineRange(symbol.lineRange, range) &&
      sameSourceSpan(symbol.declarationSpan, span),
  );
}

function certifiedIdentifierCallTarget(
  file: SourceFile,
  call: ts.CallExpression,
  scopes: CallBindingScopes,
  byName: ReadonlyMap<string, readonly CodeSymbol[]>,
  importBindings: readonly CodeImportBinding[],
): CodeSymbol | undefined {
  return typeScriptCompiler().isIdentifier(call.expression)
    ? certifiedIdentifierTarget(file, call.expression, scopes, byName, importBindings)
    : undefined;
}

function sameSourceSpan(
  left: CodeSymbol["declarationSpan"],
  right: CodeSymbol["declarationSpan"],
): boolean {
  if (left === undefined || right === undefined) return false;
  return (
    left.startColumn === right.startColumn &&
    left.endLine === right.endLine &&
    left.endColumn === right.endColumn
  );
}

function callableDeclaration(node: ts.Node): ts.Node | undefined {
  const compiler = typeScriptCompiler();
  if (compiler.isFunctionDeclaration(node) || compiler.isMethodDeclaration(node)) return node;
  if (!compiler.isFunctionExpression(node) && !compiler.isArrowFunction(node)) return undefined;
  let expression: ts.Node = node;
  while (transparentReturnedExpression(expression.parent)) expression = expression.parent;
  const parent = expression.parent;
  return (compiler.isVariableDeclaration(parent) && sameNode(parent.initializer, expression)) ||
    (compiler.isExportAssignment(parent) &&
      !parent.isExportEquals &&
      parent.expression === expression)
    ? parent
    : undefined;
}

function callableDeclarationName(node: ts.Node): string | undefined {
  const compiler = typeScriptCompiler();
  if (compiler.isExportAssignment(node)) return "default";
  if (compiler.isFunctionDeclaration(node))
    return declarationNameText(node.name) ?? (hasDefaultModifier(node) ? "default" : undefined);
  if (compiler.isMethodDeclaration(node) || compiler.isVariableDeclaration(node))
    return declarationNameText(node.name);
  return undefined;
}

function containingCallableDefinition(
  file: SourceFile,
  reference: ts.Node,
  byName: ReadonlyMap<string, readonly CodeSymbol[]>,
): CodeCallEdge["callerDefinition"] {
  if (file.syntaxTree === undefined) return undefined;
  let owner: ts.Node = reference.parent;
  while (!typeScriptCompiler().isSourceFile(owner)) {
    if (typeScriptCompiler().isFunctionLike(owner)) {
      const declaration = callableDeclaration(owner);
      const name = declaration === undefined ? undefined : callableDeclarationName(declaration);
      if (declaration === undefined || name === undefined) return undefined;
      const range = nodeLineRange(file.syntaxTree, declaration);
      const span = nodeSourceSpan(file.syntaxTree, declaration);
      const symbol = (byName.get(name.toLowerCase()) ?? []).find(
        (candidate) =>
          candidate.parser === "typescript-compiler-ast" &&
          candidate.scopePath === file.scopePath &&
          candidate.name === name &&
          sameLineRange(candidate.lineRange, range) &&
          sameSourceSpan(candidate.declarationSpan, span),
      );
      return symbol === undefined
        ? undefined
        : { name: symbol.name, lineRange: symbol.lineRange, declarationSpan: span };
    }
    owner = owner.parent;
  }
  return undefined;
}

function observedTypescriptCallTarget(
  certified: CodeSymbol | undefined,
  heuristic: ReturnType<typeof resolveCallTarget>,
): ReturnType<typeof resolveCallTarget> {
  if (certified !== undefined) return { symbol: certified, confidence: "resolved" };
  return heuristic === undefined ? undefined : { ...heuristic, confidence: "heuristic" };
}

function appendTypescriptCall(
  file: SourceFile,
  observation: { readonly node: ts.CallExpression; readonly sourceFile: ts.SourceFile },
  byName: ReadonlyMap<string, readonly CodeSymbol[]>,
  imports: readonly CodeImportEdge[],
  importBindings: readonly CodeImportBinding[],
  bindingScopes: CallBindingScopes,
  calls: CodeCallEdge[],
): void {
  const { node, sourceFile } = observation;
  const name = calleeNameFromExpression(node.expression);
  if (name === undefined || IGNORED_CALL_NAMES.has(name.toLowerCase())) return;
  const certified = certifiedIdentifierCallTarget(
    file,
    node,
    bindingScopes,
    byName,
    importBindings,
  );
  const heuristic = resolveCallTarget(file.scopePath, name, byName, imports, importBindings);
  const resolved = observedTypescriptCallTarget(certified, heuristic);
  if (resolved === undefined) return;
  const callerDefinition = containingCallableDefinition(file, node, byName);
  calls.push({
    callerPath: file.scopePath,
    callerLine: nodeStartLine(sourceFile, node),
    callerSpan: nodeSourceSpan(sourceFile, node),
    ...(callerDefinition === undefined ? {} : { callerDefinition }),
    calleeName: name,
    targetName: resolved.symbol.name,
    targetPath: resolved.symbol.scopePath,
    targetLineRange: resolved.symbol.lineRange,
    confidence: resolved.confidence,
    parser: "typescript-compiler-ast",
    ...(certified === undefined
      ? {}
      : { binding: "lexical" as const, targetDeclarationSpan: certified.declarationSpan }),
    ...(callReturnsOwnValue(node) ? { resultUsage: "returned" as const } : {}),
    ...(callIsDirectlyAwaited(node) ? { awaited: true as const } : {}),
  });
}

function collectTypescriptCalls(
  file: SourceFile,
  byName: ReadonlyMap<string, readonly CodeSymbol[]>,
  imports: readonly CodeImportEdge[],
  importBindings: readonly CodeImportBinding[],
): readonly CodeCallEdge[] {
  const sourceFile = file.syntaxTree;
  if (sourceFile === undefined) return [];
  const calls: CodeCallEdge[] = [];
  const bindingScopes = collectCallBindingScopes(sourceFile);
  const visit = (node: ts.Node): void => {
    if (typeScriptCompiler().isCallExpression(node))
      appendTypescriptCall(
        file,
        { node, sourceFile },
        byName,
        imports,
        importBindings,
        bindingScopes,
        calls,
      );
    typeScriptCompiler().forEachChild(node, visit);
  };
  visit(sourceFile);
  return calls;
}

function isDeclarationNameIdentifier(node: ts.Identifier): boolean {
  const parent = node.parent;
  return (
    (typeScriptCompiler().isFunctionDeclaration(parent) && parent.name === node) ||
    (typeScriptCompiler().isClassDeclaration(parent) && parent.name === node) ||
    (typeScriptCompiler().isInterfaceDeclaration(parent) && parent.name === node) ||
    (typeScriptCompiler().isTypeAliasDeclaration(parent) && parent.name === node) ||
    (typeScriptCompiler().isEnumDeclaration(parent) && parent.name === node) ||
    (typeScriptCompiler().isModuleDeclaration(parent) && parent.name === node) ||
    (typeScriptCompiler().isMethodDeclaration(parent) && parent.name === node) ||
    (typeScriptCompiler().isVariableDeclaration(parent) && parent.name === node) ||
    (typeScriptCompiler().isParameter(parent) && parent.name === node) ||
    (typeScriptCompiler().isPropertyDeclaration(parent) && parent.name === node) ||
    (typeScriptCompiler().isPropertySignature(parent) && parent.name === node)
  );
}

function isNonReferenceIdentifier(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (isDeclarationNameIdentifier(node)) {
    return true;
  }
  if (
    typeScriptCompiler().isImportSpecifier(parent) ||
    typeScriptCompiler().isImportClause(parent) ||
    typeScriptCompiler().isNamespaceImport(parent)
  ) {
    return true;
  }
  if (typeScriptCompiler().isExportSpecifier(parent)) {
    return true;
  }
  if (typeScriptCompiler().isPropertyAccessExpression(parent) && parent.name === node) {
    return true;
  }
  if (typeScriptCompiler().isQualifiedName(parent) && parent.right === node) {
    return true;
  }
  if (
    (typeScriptCompiler().isPropertyAssignment(parent) ||
      typeScriptCompiler().isMethodDeclaration(parent) ||
      typeScriptCompiler().isPropertyDeclaration(parent) ||
      typeScriptCompiler().isPropertySignature(parent)) &&
    parent.name === node
  ) {
    return true;
  }
  return false;
}

function resolveReferenceTarget(
  file: SourceFile,
  referenceName: string,
  byName: ReadonlyMap<string, readonly CodeSymbol[]>,
  importBindings: readonly CodeImportBinding[],
): { readonly symbol: CodeSymbol; readonly confidence: "resolved" | "heuristic" } | undefined {
  const importedSymbol = resolveImportedSymbolTarget(referenceName, byName, importBindings);
  if (importedSymbol !== undefined) {
    return { symbol: importedSymbol, confidence: "resolved" };
  }
  const candidates = byName.get(referenceName.toLowerCase()) ?? [];
  const local = candidates.find((symbol) => symbol.scopePath === file.scopePath);
  if (local !== undefined) {
    return { symbol: local, confidence: "resolved" };
  }
  if (candidates.length === 1) {
    const [candidate] = candidates;
    if (candidate !== undefined) {
      return { symbol: candidate, confidence: "heuristic" };
    }
  }
  return undefined;
}

function collectReferences(
  files: readonly SourceFile[],
  symbols: readonly CodeSymbol[],
  importBindings: readonly CodeImportBinding[],
): readonly CodeReferenceEdge[] {
  const byName = new Map<string, CodeSymbol[]>();
  for (const symbol of symbols) {
    const key = symbol.name.toLowerCase();
    byName.set(key, [...(byName.get(key) ?? []), symbol]);
  }
  const bindingsByFile = groupImportBindingsByFile(importBindings);
  return files.flatMap((file) =>
    file.syntaxTree === undefined
      ? collectPolyglotReferences(file, byName, bindingsByFile.get(file.scopePath) ?? [])
      : collectTypescriptReferences(file, byName, bindingsByFile.get(file.scopePath) ?? []),
  );
}

function collectPolyglotReferences(
  file: SourceFile,
  byName: ReadonlyMap<string, readonly CodeSymbol[]>,
  importBindings: readonly CodeImportBinding[],
): readonly CodeReferenceEdge[] {
  const references: CodeReferenceEdge[] = [];
  const seen = new Set<string>();
  const lines = polyglotIdentifierScanLines(file);
  lines.forEach((line, index) => {
    const lineNo = index + 1;
    if (isPolyglotImportOrNamespaceLine(line)) {
      return;
    }
    for (const match of line.matchAll(/\b([A-Za-z_$][\w$]*)\b/gu)) {
      const name = match[1];
      if (name === undefined || IGNORED_CALL_NAMES.has(name.toLowerCase())) {
        continue;
      }
      const range = lineRange(lineNo);
      const resolved = resolveReferenceTarget(file, name, byName, importBindings);
      if (
        resolved === undefined ||
        (resolved.symbol.scopePath === file.scopePath &&
          sameLineRange(resolved.symbol.lineRange, range))
      ) {
        continue;
      }
      const key = [
        file.scopePath,
        String(lineNo),
        name,
        resolved.symbol.scopePath,
        resolved.symbol.name,
      ].join("|");
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      references.push({
        referencerPath: file.scopePath,
        referenceLineRange: range,
        referenceName: name,
        targetName: resolved.symbol.name,
        targetPath: resolved.symbol.scopePath,
        targetLineRange: resolved.symbol.lineRange,
        confidence: resolved.confidence,
        parser: "polyglot-regex",
      });
    }
  });
  return references;
}

function isPolyglotImportOrNamespaceLine(line: string): boolean {
  return /^\s*(?:import|from|package|using|namespace)\b/u.test(line);
}

function appendTypescriptReference(
  file: SourceFile,
  observation: { readonly node: ts.Identifier; readonly sourceFile: ts.SourceFile },
  byName: ReadonlyMap<string, readonly CodeSymbol[]>,
  importBindings: readonly CodeImportBinding[],
  bindingScopes: CallBindingScopes,
  references: CodeReferenceEdge[],
  seen: Set<string>,
): void {
  const { node, sourceFile } = observation;
  const certified = certifiedIdentifierTarget(file, node, bindingScopes, byName, importBindings);
  const resolved =
    certified === undefined
      ? resolveReferenceTarget(file, node.text, byName, importBindings)
      : { symbol: certified, confidence: "resolved" as const };
  const range = nodeLineRange(sourceFile, node);
  const span = nodeSourceSpan(sourceFile, node);
  if (
    resolved === undefined ||
    (resolved.symbol.scopePath === file.scopePath &&
      sameLineRange(resolved.symbol.lineRange, range) &&
      (certified === undefined || sameSourceSpan(resolved.symbol.declarationSpan, span)))
  )
    return;
  const key = [
    file.scopePath,
    String(range.startLine),
    String(range.endLine),
    String(span.startColumn),
    String(span.endColumn),
    node.text,
    resolved.symbol.scopePath,
    resolved.symbol.name,
  ].join("|");
  if (seen.has(key)) return;
  seen.add(key);
  const referencerDefinition =
    certified === undefined ? undefined : containingCallableDefinition(file, node, byName);
  references.push({
    referencerPath: file.scopePath,
    referenceLineRange: range,
    referenceSpan: span,
    ...(referencerDefinition === undefined ? {} : { referencerDefinition }),
    referenceName: node.text,
    targetName: resolved.symbol.name,
    targetPath: resolved.symbol.scopePath,
    targetLineRange: resolved.symbol.lineRange,
    confidence: resolved.confidence,
    parser: "typescript-compiler-ast",
    ...(certified === undefined
      ? {}
      : { binding: "lexical" as const, targetDeclarationSpan: certified.declarationSpan }),
  });
}

function collectTypescriptReferences(
  file: SourceFile,
  byName: ReadonlyMap<string, readonly CodeSymbol[]>,
  importBindings: readonly CodeImportBinding[],
): readonly CodeReferenceEdge[] {
  const sourceFile = file.syntaxTree;
  if (sourceFile === undefined) return [];
  const references: CodeReferenceEdge[] = [];
  const seen = new Set<string>();
  const bindingScopes = collectCallBindingScopes(sourceFile);
  const visit = (node: ts.Node): void => {
    if (typeScriptCompiler().isIdentifier(node) && !isNonReferenceIdentifier(node))
      appendTypescriptReference(
        file,
        { node, sourceFile },
        byName,
        importBindings,
        bindingScopes,
        references,
        seen,
      );
    typeScriptCompiler().forEachChild(node, visit);
  };
  visit(sourceFile);
  return references;
}

function sameLineRange(left: LineRange, right: LineRange): boolean {
  return left.startLine === right.startLine && left.endLine === right.endLine;
}

function pathOnlyRouteInput(path: string): string {
  if (/^[A-Za-z][A-Za-z\d+.-]*:\/\//u.test(path)) {
    try {
      return new URL(path).pathname;
    } catch {
      return path;
    }
  }
  return path.split(/[?#]/u)[0] ?? path;
}

// Replaces every non-empty `<...>` (or `{...}`) span with ":param" using a single forward scan
// instead of a `/<[^>]+>/g`-style regex. An unclosed opening bracket makes the negated character
// class scan all the way to the end of the string before failing, and an unanchored global regex
// then retries that same failing scan from every subsequent position - O(n^2) on a string with
// many unclosed brackets. A finite bound on the bracket contents avoids the blowup but silently
// leaves long-but-legitimate segments un-normalized (raw "<...>"/"{...}" text in the route path),
// which is a correctness regression for a code-intelligence index. Scanning forward once, and
// giving up on further close-bracket lookups for the rest of the string the first time one is not
// found, keeps this exactly linear for any input while normalizing brackets of any length.
function collapseBracketedRouteSegments(text: string, open: string, close: string): string {
  let result = "";
  let index = 0;
  let noCloseRemaining = false;
  while (index < text.length) {
    const character = text[index] ?? "";
    if (!noCloseRemaining && character === open) {
      const closeIndex = text.indexOf(close, index + 1);
      if (closeIndex < 0) {
        noCloseRemaining = true;
      } else if (closeIndex > index + 1) {
        result += ":param";
        index = closeIndex + 1;
        continue;
      }
    }
    result += character;
    index += 1;
  }
  return result;
}

function normalizeRoutePath(path: string): string {
  const pathOnly = pathOnlyRouteInput(path);
  const collapsed = `/${pathOnly}`.replace(/\/+/gu, "/");
  const anchored = collapsed.replace(/^\/\^/u, "/").replace(/\$$/u, "");
  const withoutAngleBrackets = collapseBracketedRouteSegments(anchored, "<", ">");
  const withoutNamedCaptures = withoutAngleBrackets
    .replace(/\(\?P<[^>]+>[^)]+\)/gu, ":param")
    .replace(/\$\{[^}]+\}/gu, ":param");
  const withoutBraces = collapseBracketedRouteSegments(withoutNamedCaptures, "{", "}");
  return withoutBraces.replace(/:[A-Za-z_][\w-]*/gu, ":param").replace(/\/$/u, "") || "/";
}

function combineRoutePath(prefix: string | undefined, path: string): string {
  if (prefix === undefined || prefix.length === 0 || prefix === "/") {
    return path;
  }
  if (path.length === 0 || path === "/") {
    return prefix;
  }
  return `${prefix.replace(/\/$/u, "")}/${path.replace(/^\//u, "")}`;
}

function braceDelta(line: string): number {
  let delta = 0;
  for (const char of line) {
    if (char === "{") {
      delta += 1;
    } else if (char === "}") {
      delta -= 1;
    }
  }
  return delta;
}

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);

interface DotNetRouteAttribute {
  readonly method: string;
  readonly path: string;
  readonly isRoute: boolean;
}

const DOT_NET_HTTP_ATTRIBUTE_METHODS: Readonly<Record<string, string>> = {
  httpdelete: "DELETE",
  httpget: "GET",
  httphead: "HEAD",
  httpoptions: "OPTIONS",
  httppatch: "PATCH",
  httppost: "POST",
  httpput: "PUT",
};

function routePathFromAttributeArgs(args: string | undefined): string {
  return /["']([^"']*)["']/u.exec(args ?? "")?.[1] ?? "";
}

function springMappingPath(args = ""): string | undefined {
  const named = /\b(?:path|value)\s*=\s*(?:\{\s*)?(["'`])([^"'`]+)\1/u.exec(args)?.[2];
  if (named !== undefined) {
    return named;
  }
  if (args.includes("=")) {
    return undefined;
  }
  return routePathFromAttributeArgs(args) || undefined;
}

function springMappingMethod(composedMethod: string | undefined, args: string | undefined): string {
  return (
    composedMethod ??
    /method\s*=\s*(?:\{\s*)?RequestMethod\.([A-Z]+)/u.exec(args ?? "")?.[1] ??
    "ANY"
  );
}

function parseDotNetRouteAttribute(line: string): DotNetRouteAttribute | undefined {
  const attr = /^\s*\[([A-Za-z_]\w*?)(?:Attribute)?(?:\((.*)\))?\]\s*$/u.exec(line);
  const rawName = attr?.[1]?.toLowerCase();
  if (rawName === undefined) {
    return undefined;
  }
  const path = routePathFromAttributeArgs(attr?.[2]);
  if (rawName === "route") {
    return { method: "ANY", path, isRoute: true };
  }
  const method = DOT_NET_HTTP_ATTRIBUTE_METHODS[rawName];
  return method === undefined ? undefined : { method, path, isRoute: false };
}

function dotNetControllerRouteToken(className: string): string {
  return className.replace(/Controller$/u, "").toLowerCase();
}

const DOT_NET_TYPE_PUNCTUATION: ReadonlySet<string> = new Set([
  "$",
  "<",
  ">",
  ",",
  ".",
  "[",
  "]",
  "?",
]);

function dotNetTokenStartsIdentifier(token: string): boolean {
  return /[A-Za-z_$]/u.test(token.charAt(0));
}

function dotNetTypeToken(token: string): boolean {
  if (!dotNetTokenStartsIdentifier(token)) return false;
  for (const char of token.slice(1)) {
    if (!/\w/u.test(char) && !DOT_NET_TYPE_PUNCTUATION.has(char)) return false;
  }
  return true;
}

function dotNetNameToken(token: string): boolean {
  if (!dotNetTokenStartsIdentifier(token)) return false;
  for (const char of token.slice(1)) {
    if (!/[\w$]/u.test(char)) return false;
  }
  return true;
}

function dotNetMethodDeclaration(line: string): boolean {
  const openingParen = line.indexOf("(");
  if (openingParen === -1) return false;
  const tokens = line.slice(0, openingParen).trim().split(/\s+/u);
  const name = tokens.at(-1);
  const typeTokens = tokens.slice(0, -1);
  return (
    name !== undefined &&
    typeTokens.length > 0 &&
    dotNetNameToken(name) &&
    typeTokens.every(dotNetTypeToken)
  );
}

function replaceDotNetRouteTokens(path: string, className: string | undefined): string {
  return className === undefined
    ? path
    : path.replace(/\[controller\]/giu, dotNetControllerRouteToken(className));
}

function dotNetMinimalApiMethod(mapMethod: string, args: string): string {
  if (mapMethod.toLowerCase() === "methods") {
    return /["']([A-Z]+)["']/u.exec(args)?.[1] ?? "ANY";
  }
  return mapMethod.toUpperCase();
}

function goHttpMethodFromMethodsArgs(args = ""): string {
  const literal = /["']([A-Z]+)["']/u.exec(args)?.[1];
  if (literal !== undefined) {
    return literal;
  }
  const constant = /\bhttp\.Method(Get|Post|Put|Patch|Delete|Head|Options)\b/u.exec(args)?.[1];
  return constant === undefined ? "ANY" : constant.toUpperCase();
}

function goRouterMethodName(method: string): string {
  return method.toUpperCase();
}

function nestHttpMethod(method: string): string {
  return method.toLowerCase() === "all" ? "ANY" : method.toUpperCase();
}

const AXIOS_CREATE_PREFIX =
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*axios\.create\s*\(\s*\{/gu;
const AXIOS_BASE_URL_SUFFIX = /^[\s\S]*?\bbaseURL\s*:\s*(["'`])([^"'`]+)\1[\s\S]*?\}\s*\)/u;

function collectAxiosBasePaths(scan: EndpointScanText): ReadonlyMap<string, string> {
  const bases = new Map<string, string>();
  AXIOS_CREATE_PREFIX.lastIndex = 0;
  let prefix: RegExpExecArray | null = AXIOS_CREATE_PREFIX.exec(scan.text);
  while (prefix !== null) {
    if (matchStartsInCode(scan, prefix)) {
      const suffix = AXIOS_BASE_URL_SUFFIX.exec(scan.text.slice(prefix.index + prefix[0].length));
      const variableName = prefix[1];
      const basePath = suffix?.[2];
      if (variableName !== undefined && basePath !== undefined) {
        bases.set(variableName, basePath);
      }
    }
    prefix = AXIOS_CREATE_PREFIX.exec(scan.text);
  }
  return bases;
}

function collectExpressRouterMounts(scan: EndpointScanText): ReadonlyMap<string, string> {
  const mounts = new Map<string, string>();
  for (const match of scan.text.matchAll(
    /\b(?:app|server)\.use\s*\(\s*(["'`])([^"'`]+)\1\s*,\s*([A-Za-z_$][\w$]*)/gu,
  )) {
    if (!matchStartsInCode(scan, match)) {
      continue;
    }
    const prefix = match[2];
    const routerName = match[3];
    if (prefix !== undefined && routerName !== undefined) {
      mounts.set(routerName, prefix);
    }
  }
  return mounts;
}

function fetchMethod(line: string): string {
  return /\bmethod\s*:\s*(["'`])([A-Z]+)\1/iu.exec(line)?.[2]?.toUpperCase() ?? "GET";
}

function collectFetchClientEndpoints(
  file: SourceFile,
  scan: EndpointScanText,
): readonly ApiEndpoint[] {
  const endpoints: ApiEndpoint[] = [];
  for (const match of scan.text.matchAll(/\bfetch\s*\(\s*(["'`])([^"'`]+)\1([\s\S]*?)\)/gu)) {
    if (!matchStartsInCode(scan, match)) {
      continue;
    }
    const path = match[2];
    if (path === undefined) {
      continue;
    }
    endpoints.push({
      role: "client",
      method: fetchMethod(match[0]),
      path: normalizeRoutePath(path),
      scopePath: file.scopePath,
      lineRange: lineRange(lineNumberAtOffset(file.text, match.index)),
      language: file.language,
      parser: "polyglot-regex",
    });
  }
  return endpoints;
}

function namedStringArg(args: string | undefined, name: string): string | undefined {
  const pattern = new RegExp(`\\b${name}\\s*=\\s*(["'\`])([^"'\`]+)\\1`, "u");
  return pattern.exec(args ?? "")?.[2];
}

function collectDeclaredPythonPrefixes(
  scan: EndpointScanText,
  constructor: "APIRouter" | "Blueprint",
  argumentName: "prefix" | "url_prefix",
): ReadonlyMap<string, string> {
  const prefixes = new Map<string, string>();
  const pattern = new RegExp(
    String.raw`\b([A-Za-z_][\w]*)\s*=\s*${constructor}\s*\(([^)]*)\)`,
    "gu",
  );
  for (const match of scan.text.matchAll(pattern)) {
    if (!matchStartsInCode(scan, match)) continue;
    const variableName = match[1];
    const prefix = namedStringArg(match[2], argumentName);
    if (variableName !== undefined && prefix !== undefined) prefixes.set(variableName, prefix);
  }
  return prefixes;
}

function applyIncludedPythonRouterPrefixes(
  scan: EndpointScanText,
  prefixes: Map<string, string>,
): void {
  for (const match of scan.text.matchAll(/\.include_router\b/gu)) {
    if (!matchStartsInCode(scan, match)) continue;
    const matchEnd = match.index + match[0].length;
    const call = /^\s*\(\s*([A-Za-z_]\w*)/u.exec(scan.text.slice(matchEnd));
    const routerName = call?.[1];
    if (routerName === undefined || call === null) continue;
    const argumentsStart = matchEnd + call[0].length;
    const argumentsEnd = scan.text.indexOf(")", argumentsStart);
    if (argumentsEnd < 0) continue;
    const prefix = namedStringArg(scan.text.slice(argumentsStart, argumentsEnd), "prefix");
    if (prefix === undefined) continue;
    prefixes.set(routerName, combineRoutePath(prefix, prefixes.get(routerName) ?? ""));
  }
}

function collectPythonRoutePrefixes(scan: EndpointScanText): ReadonlyMap<string, string> {
  const prefixes = new Map([
    ...collectDeclaredPythonPrefixes(scan, "APIRouter", "prefix"),
    ...collectDeclaredPythonPrefixes(scan, "Blueprint", "url_prefix"),
  ]);
  applyIncludedPythonRouterPrefixes(scan, prefixes);
  return prefixes;
}

interface OpenApiYamlEndpointState {
  inPaths: boolean;
  pathsIndent: number;
  currentPath: string | undefined;
  currentPathLine: number;
}

type OpenApiYamlLineResult =
  | { readonly kind: "continue" }
  | { readonly kind: "done" }
  | { readonly kind: "endpoint"; readonly endpoint: ApiEndpoint };

function openApiPathFromLine(trimmed: string): string | undefined {
  if (!trimmed.endsWith(":")) return undefined;
  const rawCandidate = trimmed.slice(0, -1).trim();
  const quoted =
    (rawCandidate.startsWith('"') && rawCandidate.endsWith('"')) ||
    (rawCandidate.startsWith("'") && rawCandidate.endsWith("'"));
  const candidate = quoted ? rawCandidate.slice(1, -1) : rawCandidate;
  return candidate.startsWith("/") && !candidate.includes(":") ? candidate : undefined;
}

function openApiYamlEndpointForLine(
  file: SourceFile,
  state: OpenApiYamlEndpointState,
  line: string,
  lineNumber: number,
): OpenApiYamlLineResult {
  const trimmed = line.trim();
  if (trimmed.length === 0 || trimmed.startsWith("#")) return { kind: "continue" };
  const indent = line.length - line.trimStart().length;
  if (!state.inPaths) {
    if (/^paths\s*:\s*$/u.test(trimmed)) {
      state.inPaths = true;
      state.pathsIndent = indent;
    }
    return { kind: "continue" };
  }
  if (indent <= state.pathsIndent && !trimmed.startsWith("/")) return { kind: "done" };
  const path = openApiPathFromLine(trimmed);
  if (path !== undefined) {
    state.currentPath = path;
    state.currentPathLine = lineNumber;
    return { kind: "continue" };
  }
  const method = /^([A-Za-z]+)\s*:\s*$/u.exec(trimmed)?.[1]?.toLowerCase();
  if (state.currentPath === undefined || method === undefined || !HTTP_METHODS.has(method)) {
    return { kind: "continue" };
  }
  return {
    kind: "endpoint",
    endpoint: {
      role: "server",
      method: method.toUpperCase(),
      path: normalizeRoutePath(state.currentPath),
      scopePath: file.scopePath,
      lineRange: lineRange(state.currentPathLine),
      language: file.language,
      parser: "polyglot-regex",
    },
  };
}

function graphqlEndpointPath(kind: string, fieldName: string): string {
  return `/graphql/${kind.toLowerCase()}/${fieldName}`;
}

function graphqlEndpoint(
  file: SourceFile,
  role: "server" | "client",
  kind: string,
  fieldName: string,
  lineNo: number,
): ApiEndpoint {
  return {
    role,
    method: kind.toUpperCase(),
    path: graphqlEndpointPath(kind, fieldName),
    scopePath: file.scopePath,
    lineRange: lineRange(lineNo),
    language: file.language,
    parser: "polyglot-regex",
  };
}

function collectGraphqlFields(segment: string): readonly string[] {
  const fields: string[] = [];
  // The leading `\s*` is nested inside the optional arg-list group rather than sitting next to
  // a second, independent `\s*` — two adjacent `\s*` runs around the same optional group let the
  // engine re-split a long whitespace-only run in O(n) ways for every position, giving O(n^2).
  for (const match of segment.matchAll(/\b([A-Za-z_]\w*)(?:\s*\([^)]*\))?\s*:/gu)) {
    const name = match[1];
    if (name !== undefined && !["schema", "type", "extend"].includes(name.toLowerCase())) {
      fields.push(name);
    }
  }
  return fields;
}

function collectGraphqlSchemaEndpoints(
  file: SourceFile,
  scan: EndpointScanText,
): readonly ApiEndpoint[] {
  const endpoints: ApiEndpoint[] = [];
  const lines = scan.lines;
  let currentKind: string | undefined;
  let braceDepth = 0;
  lines.forEach((line, index) => {
    const lineNo = index + 1;
    const typeMatch = firstCodeMatch(
      line,
      /^\s*(?:extend\s+)?type\s+(Query|Mutation)\b(.*)$/iu,
      scan,
      scan.lineOffsets[index] ?? 0,
    );
    if (typeMatch?.[1] !== undefined) {
      currentKind = typeMatch[1].toUpperCase();
      braceDepth = braceDelta(line);
    }
    if (currentKind === undefined) {
      return;
    }
    const segment =
      typeMatch?.[2] === undefined
        ? line
        : typeMatch[2].replace(/^[^{]*\{/u, "").replace(/\}\s*$/u, "");
    for (const fieldName of collectGraphqlFields(segment)) {
      endpoints.push(graphqlEndpoint(file, "server", currentKind, fieldName, lineNo));
    }
    if (typeMatch === undefined) {
      braceDepth += braceDelta(line);
    }
    if (braceDepth <= 0) {
      currentKind = undefined;
    }
  });
  return endpoints;
}

function lineNumberAtOffset(text: string, offset: number): number {
  return text.slice(0, Math.max(0, offset)).split(/\n/u).length;
}

function firstGraphqlSelectionField(operationText: string): string | undefined {
  const selectionStart = operationText.indexOf("{");
  if (selectionStart < 0) {
    return undefined;
  }
  const selection = operationText.slice(selectionStart + 1).replace(/#[^\n]*/gu, " ");
  return /\b([A-Za-z_]\w*)\s*(?:\([^)]*\))?/u.exec(selection)?.[1];
}

// A GraphQL operation keyword starts a *new* operation only when there is a line break between
// it and whatever precedes it, with nothing but non-newline whitespace in between - i.e. it
// begins its own line, however far that line is indented. Mirrors the original
// `\n\s*(?:query|mutation)` lookahead: scanning backward through same-line whitespace and
// stopping as soon as a newline is found (rather than continuing through it into the previous
// operation's content) means a keyword used mid-operation on the *same* line as other content
// (e.g. an argument name like `query: "..."`) is correctly rejected as a boundary, while any
// amount of whitespace - of any length, on any number of lines - after the last newline still
// counts. The scan is bounded by the nearest newline or non-whitespace character, so consecutive
// boundary checks never re-walk the same span of text.
function isGraphqlOperationBoundary(text: string, index: number): boolean {
  for (let i = index - 1; i >= 0; i -= 1) {
    const character = text[i];
    if (character === "\n") {
      return true;
    }
    if (character !== " " && character !== "\t" && character !== "\r") {
      return false;
    }
  }
  return true;
}

interface GraphqlOperationStart {
  readonly index: number;
  readonly kind: string;
}

function graphqlOperationStarts(text: string): readonly GraphqlOperationStart[] {
  const starts: GraphqlOperationStart[] = [];
  for (const match of text.matchAll(/\b(query|mutation)\b/giu)) {
    const kind = match[1];
    if (kind !== undefined) {
      starts.push({ index: match.index, kind });
    }
  }
  return starts;
}

function pushGraphqlOperationEndpoint(
  endpoints: ApiEndpoint[],
  file: SourceFile,
  text: string,
  baseOffset: number,
  segment: GraphqlOperationStart,
  end: number,
): void {
  const operationText = text.slice(segment.index, end);
  const fieldName = firstGraphqlSelectionField(operationText);
  if (fieldName === undefined) {
    return;
  }
  endpoints.push(
    graphqlEndpoint(
      file,
      "client",
      segment.kind,
      fieldName,
      lineNumberAtOffset(file.text, baseOffset + segment.index),
    ),
  );
}

function collectGraphqlOperationEndpoints(
  file: SourceFile,
  text: string,
  baseOffset: number,
): readonly ApiEndpoint[] {
  const endpoints: ApiEndpoint[] = [];
  // Operation boundaries are found with a forward keyword scan plus a backward whitespace walk
  // instead of a `\n\s*(query|mutation)` lookahead: an unbounded `\s*` there backtracks
  // catastrophically, while bounding it silently merges - and loses - a later operation whenever
  // the separating whitespace run exceeds the bound (e.g. operations separated by many spaces on
  // one line rather than a newline). This scan is linear and lossless for a separator of any
  // length or shape.
  const starts = graphqlOperationStarts(text);
  let segment: GraphqlOperationStart | undefined;
  starts.forEach((candidate, i) => {
    if (i > 0 && !isGraphqlOperationBoundary(text, candidate.index)) {
      return;
    }
    if (segment !== undefined) {
      pushGraphqlOperationEndpoint(endpoints, file, text, baseOffset, segment, candidate.index);
    }
    segment = candidate;
  });
  if (segment !== undefined) {
    pushGraphqlOperationEndpoint(endpoints, file, text, baseOffset, segment, text.length);
  }
  return endpoints;
}

function collectGraphqlClientEndpoints(
  file: SourceFile,
  scan = maskEndpointCommentOrDocstringText(file.text, file.language),
): readonly ApiEndpoint[] {
  const endpoints: ApiEndpoint[] = [];
  for (const tag of scan.text.matchAll(/\b(?:gql|graphql)\s*`([\s\S]*?)`/gu)) {
    if (!matchStartsInCode(scan, tag)) {
      continue;
    }
    const operation = tag[1] ?? "";
    endpoints.push(...collectGraphqlOperationEndpoints(file, operation, tag.index));
  }
  return endpoints;
}

function collectGraphqlDocumentEndpoints(file: SourceFile): readonly ApiEndpoint[] {
  const scan = maskEndpointCommentOrDocstringText(file.text, file.language);
  return [
    ...collectGraphqlSchemaEndpoints(file, scan),
    ...collectGraphqlOperationEndpoints(file, scan.text, 0),
  ];
}

function protobufEndpointPath(serviceName: string, rpcName: string): string {
  return `/protobuf/${serviceName.toLowerCase()}/${rpcName.toLowerCase()}`;
}

function protobufEndpoint(
  file: SourceFile,
  role: "server" | "client",
  serviceName: string,
  rpcName: string,
  lineNo: number,
): ApiEndpoint {
  return {
    role,
    method: "RPC",
    path: protobufEndpointPath(serviceName, rpcName),
    scopePath: file.scopePath,
    lineRange: lineRange(lineNo),
    language: file.language,
    parser: "polyglot-regex",
  };
}

function collectProtobufServiceEndpoints(file: SourceFile): readonly ApiEndpoint[] {
  const endpoints: ApiEndpoint[] = [];
  const scan = maskEndpointCommentOrDocstringText(file.text, file.language);
  const lines = scan.lines;
  let currentService: string | undefined;
  let serviceBraceDepth = 0;
  lines.forEach((line, index) => {
    const lineNo = index + 1;
    const lineOffset = scan.lineOffsets[index] ?? 0;
    const serviceMatch = firstCodeMatch(line, /\bservice\s+([A-Za-z_]\w*)\s*\{/u, scan, lineOffset);
    if (serviceMatch?.[1] !== undefined) {
      currentService = serviceMatch[1];
      serviceBraceDepth = braceDelta(line);
    }
    if (currentService !== undefined) {
      const rpcMatch = firstCodeMatch(line, /\brpc\s+([A-Za-z_]\w*)\s*\(/u, scan, lineOffset);
      if (rpcMatch?.[1] !== undefined) {
        endpoints.push(protobufEndpoint(file, "server", currentService, rpcMatch[1], lineNo));
      }
      if (serviceMatch === undefined) {
        serviceBraceDepth += braceDelta(line);
      }
      if (serviceBraceDepth <= 0 && line.includes("}")) {
        currentService = undefined;
        serviceBraceDepth = 0;
      }
    }
  });
  return endpoints;
}

function collectProtobufClientEndpoints(
  file: SourceFile,
  scan: EndpointScanText,
): readonly ApiEndpoint[] {
  const endpoints: ApiEndpoint[] = [];
  const clientServicesByVariable = new Map<string, string>();
  const lines = scan.lines;
  lines.forEach((line, index) => {
    const lineNo = index + 1;
    const lineOffset = scan.lineOffsets[index] ?? 0;
    for (const declaration of line.matchAll(
      /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*new\s+([A-Za-z_]\w*?)(?:Client)?\s*\(/gu,
    )) {
      if (!scan.isCodeAt(lineOffset + declaration.index)) {
        continue;
      }
      const variableName = declaration[1];
      const serviceName = declaration[2];
      if (variableName !== undefined && serviceName !== undefined) {
        clientServicesByVariable.set(variableName, serviceName);
      }
    }
    for (const call of line.matchAll(/\b([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\s*\(/gu)) {
      if (!scan.isCodeAt(lineOffset + call.index)) {
        continue;
      }
      const variableName = call[1];
      const rpcName = call[2];
      if (variableName === undefined || rpcName === undefined) {
        continue;
      }
      const serviceName = clientServicesByVariable.get(variableName);
      if (serviceName !== undefined) {
        endpoints.push(protobufEndpoint(file, "client", serviceName, rpcName, lineNo));
      }
    }
  });
  return endpoints;
}

function collectOpenApiJsonEndpoints(file: SourceFile): readonly ApiEndpoint[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(file.text);
  } catch {
    return [];
  }
  if (!isRecord(parsed) || !isRecord(parsed.paths)) {
    return [];
  }
  const endpoints: ApiEndpoint[] = [];
  for (const [path, operations] of Object.entries(parsed.paths)) {
    if (!isRecord(operations)) {
      continue;
    }
    for (const method of Object.keys(operations)) {
      if (!HTTP_METHODS.has(method.toLowerCase())) {
        continue;
      }
      endpoints.push({
        role: "server",
        method: method.toUpperCase(),
        path: normalizeRoutePath(path),
        scopePath: file.scopePath,
        lineRange: lineRange(1),
        language: file.language,
        parser: "polyglot-regex",
      });
    }
  }
  return endpoints;
}

function collectOpenApiYamlEndpoints(file: SourceFile): readonly ApiEndpoint[] {
  const endpoints: ApiEndpoint[] = [];
  const lines = file.text.split(/\r?\n/u);
  const state: OpenApiYamlEndpointState = {
    inPaths: false,
    pathsIndent: -1,
    currentPath: undefined,
    currentPathLine: 1,
  };
  for (let index = 0; index < lines.length; index += 1) {
    const result = openApiYamlEndpointForLine(file, state, lines[index] ?? "", index + 1);
    if (result.kind === "done") break;
    if (result.kind === "endpoint") endpoints.push(result.endpoint);
  }
  return endpoints;
}

function collectOpenApiEndpoints(file: SourceFile): readonly ApiEndpoint[] {
  return extension(file.scopePath) === "json"
    ? collectOpenApiJsonEndpoints(file)
    : collectOpenApiYamlEndpoints(file);
}

interface EndpointCollectionState {
  pendingSpringClassPrefix: string | undefined;
  springClassPrefix: string | undefined;
  springClassBraceDepth: number;
  insideSpringClass: boolean;
  springAnyClassBraceDepth: number;
  pendingDotNetClassRoute: string | undefined;
  pendingDotNetMethodRoute: string | undefined;
  pendingDotNetMethod: string | undefined;
  dotNetClassPrefix: string | undefined;
  dotNetClassName: string | undefined;
  dotNetClassBraceDepth: number;
  pendingNestClassPrefix: string | undefined;
  nestClassPrefix: string | undefined;
  nestClassBraceDepth: number;
}

interface EndpointLineContext {
  readonly file: SourceFile;
  readonly scan: EndpointScanText;
  readonly endpoints: ApiEndpoint[];
  readonly state: EndpointCollectionState;
  readonly line: string;
  readonly lineNo: number;
  readonly lineOffset: number;
  readonly hasRtkQueryApi: boolean;
  readonly axiosBasePaths: ReadonlyMap<string, string>;
  readonly expressRouterMounts: ReadonlyMap<string, string>;
  readonly pythonRoutePrefixes: ReadonlyMap<string, string>;
}

function createEndpointCollectionState(): EndpointCollectionState {
  return {
    pendingSpringClassPrefix: undefined,
    springClassPrefix: undefined,
    springClassBraceDepth: 0,
    insideSpringClass: false,
    springAnyClassBraceDepth: 0,
    pendingDotNetClassRoute: undefined,
    pendingDotNetMethodRoute: undefined,
    pendingDotNetMethod: undefined,
    dotNetClassPrefix: undefined,
    dotNetClassName: undefined,
    dotNetClassBraceDepth: 0,
    pendingNestClassPrefix: undefined,
    nestClassPrefix: undefined,
    nestClassBraceDepth: 0,
  };
}

function emitEndpoint(
  context: EndpointLineContext,
  role: "server" | "client",
  method: string,
  path: string,
): void {
  context.endpoints.push({
    role,
    method: method.toUpperCase(),
    path: normalizeRoutePath(path),
    scopePath: context.file.scopePath,
    lineRange: lineRange(context.lineNo),
    language: context.file.language,
    parser: "polyglot-regex",
  });
}

function detectEndpointClassDeclarations(context: EndpointLineContext): void {
  const { line, lineOffset, scan, state } = context;
  const springClass = firstCodeMatch(
    line,
    /\b(?:class|interface|record)\s+[A-Za-z_][\w$]*/u,
    scan,
    lineOffset,
  );
  if (springClass !== undefined) {
    state.insideSpringClass = true;
    state.springAnyClassBraceDepth = 0;
    if (state.pendingSpringClassPrefix !== undefined) {
      state.springClassPrefix = state.pendingSpringClassPrefix;
      state.pendingSpringClassPrefix = undefined;
      state.springClassBraceDepth = 0;
    }
  }
  const nestClass = firstCodeMatch(line, /\bclass\s+[A-Za-z_][\w$]*/u, scan, lineOffset);
  if (state.pendingNestClassPrefix !== undefined && nestClass !== undefined) {
    state.nestClassPrefix = state.pendingNestClassPrefix;
    state.pendingNestClassPrefix = undefined;
    state.nestClassBraceDepth = 0;
  }
  const className = firstCodeMatch(line, /\bclass\s+([A-Za-z_]\w*)/u, scan, lineOffset)?.[1];
  if (state.pendingDotNetClassRoute !== undefined && className !== undefined) {
    state.dotNetClassPrefix = replaceDotNetRouteTokens(state.pendingDotNetClassRoute, className);
    state.dotNetClassName = className;
    state.pendingDotNetClassRoute = undefined;
    state.dotNetClassBraceDepth = 0;
  }
}

function collectDotNetLineEndpoints(context: EndpointLineContext): void {
  const { line, lineOffset, scan, state } = context;
  const route = parseDotNetRouteAttribute(line);
  if (route !== undefined) {
    const path = replaceDotNetRouteTokens(route.path, state.dotNetClassName);
    if (route.isRoute) {
      if (state.dotNetClassName === undefined) state.pendingDotNetClassRoute = path;
      else state.pendingDotNetMethodRoute = path;
    } else {
      state.pendingDotNetMethod = route.method;
      if (path.length > 0) state.pendingDotNetMethodRoute = path;
    }
  } else if (
    (state.pendingDotNetMethod !== undefined || state.pendingDotNetMethodRoute !== undefined) &&
    dotNetMethodDeclaration(line)
  ) {
    emitEndpoint(
      context,
      "server",
      state.pendingDotNetMethod ?? "ANY",
      combineRoutePath(state.dotNetClassPrefix, state.pendingDotNetMethodRoute ?? ""),
    );
    state.pendingDotNetMethod = undefined;
    state.pendingDotNetMethodRoute = undefined;
  }
  const minimal = firstCodeMatch(
    line,
    /\b\w+\.Map(Get|Post|Put|Patch|Delete|Head|Options|Methods)\s*\(\s*(["'`])([^"'`]+)\2([^)]*)/u,
    scan,
    lineOffset,
  );
  if (minimal?.[1] !== undefined && minimal[3] !== undefined) {
    emitEndpoint(
      context,
      "server",
      dotNetMinimalApiMethod(minimal[1], minimal[4] ?? ""),
      minimal[3],
    );
  }
}

function collectSpringLineEndpoints(context: EndpointLineContext): void {
  const { line, lineOffset, scan, state } = context;
  const spring = firstCodeMatch(
    line,
    /@(?:(Get|Post|Put|Patch|Delete)Mapping|RequestMapping)(?:\s*\(([^)]*)\))?/u,
    scan,
    lineOffset,
  );
  if (spring === undefined) return;
  const isRequestMapping = line.includes("@RequestMapping");
  const method = springMappingMethod(spring[1], spring[2]);
  const path = springMappingPath(spring[2]);
  if (isRequestMapping && !state.insideSpringClass && state.springClassPrefix === undefined) {
    if (path !== undefined) state.pendingSpringClassPrefix = path;
  } else if (path !== undefined || (!isRequestMapping && state.insideSpringClass)) {
    emitEndpoint(context, "server", method, combineRoutePath(state.springClassPrefix, path ?? ""));
  }
}

function quotedCallArgument(text: string): string | undefined {
  let cursor = 0;
  while (text[cursor] === " " || text[cursor] === "\t") cursor += 1;
  if (text[cursor] !== "(") return undefined;
  cursor += 1;
  while (text[cursor] === " " || text[cursor] === "\t") cursor += 1;
  const quote = text[cursor];
  if (quote !== '"' && quote !== "'" && quote !== "`") return undefined;
  const end = text.indexOf(quote, cursor + 1);
  return end < 0 ? undefined : text.slice(cursor + 1, end);
}

function collectNestLineEndpoints(context: EndpointLineContext): void {
  const { file, line, lineOffset, scan, state } = context;
  if (file.language !== "typescript" && file.language !== "javascript") return;
  const controller = firstCodeMatch(line, /@Controller\b/u, scan, lineOffset);
  if (controller !== undefined) {
    const afterMarker = line.slice(controller.index + controller[0].length);
    state.pendingNestClassPrefix = quotedCallArgument(afterMarker) ?? "";
  }
  const route = firstCodeMatch(
    line,
    /@(Get|Post|Put|Patch|Delete|Head|Options|All)\b/u,
    scan,
    lineOffset,
  );
  if (route?.[1] !== undefined) {
    const afterMarker = line.slice(route.index + route[0].length);
    if (!/^\s*\(/u.test(afterMarker)) return;
    emitEndpoint(
      context,
      "server",
      nestHttpMethod(route[1]),
      combineRoutePath(state.nestClassPrefix, quotedCallArgument(afterMarker) ?? ""),
    );
  }
}

function isExpressServerObject(name: string, mounts: ReadonlyMap<string, string>): boolean {
  return ["app", "router", "server"].includes(name) || mounts.has(name);
}

function collectExpressLineEndpoints(context: EndpointLineContext): void {
  const { line, lineOffset, scan, expressRouterMounts } = context;
  const direct = firstCodeMatch(
    line,
    /\b([A-Z_$][\w$]*)\.(get|post|put|patch|delete|head|options)\s*\(\s*["']([^"']+)["']/iu,
    scan,
    lineOffset,
  );
  if (direct?.[1] !== undefined && direct[2] !== undefined && direct[3] !== undefined) {
    const path = combineRoutePath(expressRouterMounts.get(direct[1]), direct[3]);
    if (isExpressServerObject(direct[1], expressRouterMounts)) {
      emitEndpoint(context, "server", direct[2], path);
    }
  }
  const chained = firstCodeMatch(
    line,
    /\b([A-Z_$][\w$]*)\.route\s*\(\s*(["'`])([^"'`]+)\2\s*\)\s*\.\s*(get|post|put|patch|delete|head|options)\b/iu,
    scan,
    lineOffset,
  );
  if (chained?.[1] !== undefined && chained[3] !== undefined && chained[4] !== undefined) {
    const path = combineRoutePath(expressRouterMounts.get(chained[1]), chained[3]);
    if (isExpressServerObject(chained[1], expressRouterMounts)) {
      emitEndpoint(context, "server", chained[4], path);
    }
  }
}

const PYTHON_ROUTE_RE = /@([A-Z_]\w*(?:\.[A-Z_]\w*)*)\.route\s*\(\s*["']([^"']+)["']/iu;
const PYTHON_ROUTE_METHOD_RE = /methods\s*=\s*\[["']([A-Z]+)["']/giu;

function pythonRouteMethod(line: string, route: RegExpExecArray): string {
  const afterRoute = line.slice(route.index + route[0].length);
  const closeParen = afterRoute.indexOf(")");
  const argsTail = closeParen === -1 ? afterRoute : afterRoute.slice(0, closeParen);
  let method = "ANY";
  for (const match of argsTail.matchAll(PYTHON_ROUTE_METHOD_RE)) {
    method = match[1] ?? method;
  }
  return method;
}

function collectPythonLineEndpoints(context: EndpointLineContext): void {
  const { file, line, lineOffset, scan, pythonRoutePrefixes } = context;
  const route = firstCodeMatch(line, PYTHON_ROUTE_RE, scan, lineOffset);
  if (route?.[1] !== undefined && route[2] !== undefined) {
    emitEndpoint(
      context,
      "server",
      pythonRouteMethod(line, route),
      combineRoutePath(pythonRoutePrefixes.get(route[1]), route[2]),
    );
  }
  const methodRoute = firstCodeMatch(
    line,
    /@([A-Z_]\w*(?:\.[A-Z_]\w*)*)\.(get|post|put|patch|delete|head|options)\s*\(\s*["']([^"']+)["']/iu,
    scan,
    lineOffset,
  );
  if (
    methodRoute?.[1] !== undefined &&
    methodRoute[2] !== undefined &&
    methodRoute[3] !== undefined
  ) {
    emitEndpoint(
      context,
      "server",
      methodRoute[2],
      combineRoutePath(pythonRoutePrefixes.get(methodRoute[1]), methodRoute[3]),
    );
  }
  if (file.language !== "python") return;
  const django = firstCodeMatch(
    line,
    /\b(?:path|re_path|url)\s*\(\s*r?(["'])([^"']+)\1/iu,
    scan,
    lineOffset,
  );
  if (django?.[2] !== undefined) emitEndpoint(context, "server", "ANY", django[2]);
}

function collectGoLineEndpoints(context: EndpointLineContext): void {
  const { file, line, lineOffset, scan } = context;
  if (file.language !== "go") return;
  const standard = firstCodeMatch(
    line,
    /\bhttp\.HandleFunc\s*\(\s*["']([^"']+)["']/u,
    scan,
    lineOffset,
  );
  if (standard?.[1] !== undefined) emitEndpoint(context, "server", "ANY", standard[1]);
  const methodRoute = firstCodeMatch(
    line,
    /\b[A-Z_]\w*\.(Get|Post|Put|Patch|Delete|Head|Options)\s*\(\s*(["'`])([^"'`]+)\2/iu,
    scan,
    lineOffset,
  );
  if (methodRoute?.[1] !== undefined && methodRoute[3] !== undefined) {
    emitEndpoint(context, "server", goRouterMethodName(methodRoute[1]), methodRoute[3]);
  }
  const handleFunc = firstCodeMatch(
    line,
    /\b[A-Za-z_]\w*\.HandleFunc\s*\(\s*(["'`])([^"'`]+)\1[^)]*\)(?:\.Methods\s*\(([^)]*)\))?/u,
    scan,
    lineOffset,
  );
  if (handleFunc?.[2] !== undefined) {
    emitEndpoint(context, "server", goHttpMethodFromMethodsArgs(handleFunc[3]), handleFunc[2]);
  }
}

function collectRtkLineEndpoints(context: EndpointLineContext): void {
  if (!context.hasRtkQueryApi) return;
  const { line, lineOffset, scan } = context;
  const direct = firstCodeMatch(
    line,
    /\bquery\s*:\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*(["'`])([^"'`]+)\1/u,
    scan,
    lineOffset,
  );
  if (direct?.[2] !== undefined) emitEndpoint(context, "client", "ANY", direct[2]);
  const url = firstCodeMatch(line, /\burl\s*:\s*(["'`])([^"'`]+)\1/u, scan, lineOffset);
  if (url?.[2] === undefined) return;
  const method =
    firstCodeMatch(line, /\bmethod\s*:\s*(["'])([A-Z]+)\1/iu, scan, lineOffset)?.[2] ?? "ANY";
  emitEndpoint(context, "client", method, url[2]);
}

function collectAxiosLineEndpoints(context: EndpointLineContext): void {
  const { line, lineOffset, scan, axiosBasePaths } = context;
  const call = firstCodeMatch(
    line,
    /\b([A-Z_$][\w$]*)\.(get|post|put|patch|delete)\s*\(\s*(["'`])([^"'`]+)\3/iu,
    scan,
    lineOffset,
  );
  if (call?.[1] === undefined || call[2] === undefined || call[4] === undefined) return;
  const objectName = call[1];
  if (!["axios", "client", "api"].includes(objectName) && !axiosBasePaths.has(objectName)) return;
  emitEndpoint(
    context,
    "client",
    call[2],
    combineRoutePath(axiosBasePaths.get(objectName), call[4]),
  );
}

function updateSpringEndpointScopes(context: EndpointLineContext): void {
  const { line, state } = context;
  if (state.springClassPrefix !== undefined) {
    state.springClassBraceDepth += braceDelta(line);
    if (state.springClassBraceDepth <= 0 && line.includes("}")) {
      state.springClassPrefix = undefined;
      state.springClassBraceDepth = 0;
    }
  }
  if (state.insideSpringClass) {
    state.springAnyClassBraceDepth += braceDelta(line);
    if (state.springAnyClassBraceDepth <= 0 && line.includes("}")) {
      state.insideSpringClass = false;
      state.springAnyClassBraceDepth = 0;
      state.pendingSpringClassPrefix = undefined;
    }
  }
}

function updateDotNetEndpointScope(context: EndpointLineContext): void {
  const { line, state } = context;
  if (state.dotNetClassPrefix !== undefined) {
    state.dotNetClassBraceDepth += braceDelta(line);
    if (state.dotNetClassBraceDepth <= 0 && line.includes("}")) {
      state.dotNetClassPrefix = undefined;
      state.dotNetClassName = undefined;
      state.pendingDotNetMethod = undefined;
      state.pendingDotNetMethodRoute = undefined;
      state.dotNetClassBraceDepth = 0;
    }
  }
}

function updateNestEndpointScope(context: EndpointLineContext): void {
  const { line, state } = context;
  if (state.nestClassPrefix !== undefined) {
    state.nestClassBraceDepth += braceDelta(line);
    if (state.nestClassBraceDepth <= 0 && line.includes("}")) {
      state.nestClassPrefix = undefined;
      state.nestClassBraceDepth = 0;
    }
  }
}

function updateEndpointClassScopes(context: EndpointLineContext): void {
  updateSpringEndpointScopes(context);
  updateDotNetEndpointScope(context);
  updateNestEndpointScope(context);
}

function collectEndpointLine(context: EndpointLineContext): void {
  detectEndpointClassDeclarations(context);
  collectDotNetLineEndpoints(context);
  collectSpringLineEndpoints(context);
  collectNestLineEndpoints(context);
  collectExpressLineEndpoints(context);
  collectPythonLineEndpoints(context);
  collectGoLineEndpoints(context);
  collectRtkLineEndpoints(context);
  collectAxiosLineEndpoints(context);
  updateEndpointClassScopes(context);
}

function collectEndpoints(file: SourceFile): readonly ApiEndpoint[] {
  if (file.language === "openapi") {
    return collectOpenApiEndpoints(file);
  }
  if (file.language === "graphql") {
    return collectGraphqlDocumentEndpoints(file);
  }
  if (file.language === "protobuf") {
    return collectProtobufServiceEndpoints(file);
  }
  const scan = maskEndpointCommentOrDocstringText(file.text, file.language);
  const endpoints: ApiEndpoint[] = [];
  endpoints.push(
    ...collectGraphqlClientEndpoints(file, scan),
    ...collectProtobufClientEndpoints(file, scan),
    ...collectFetchClientEndpoints(file, scan),
  );
  const state = createEndpointCollectionState();
  const hasRtkQueryApi =
    /\bcreateApi\s*\(/u.test(scan.text) || /\bbuilder\.(?:query|mutation)\b/u.test(scan.text);
  const axiosBasePaths = collectAxiosBasePaths(scan);
  const expressRouterMounts = collectExpressRouterMounts(scan);
  const pythonRoutePrefixes = collectPythonRoutePrefixes(scan);
  scan.lines.forEach((line, index) => {
    collectEndpointLine({
      file,
      scan,
      endpoints,
      state,
      line,
      lineNo: index + 1,
      lineOffset: scan.lineOffsets[index] ?? 0,
      hasRtkQueryApi,
      axiosBasePaths,
      expressRouterMounts,
      pythonRoutePrefixes,
    });
  });
  return endpoints;
}

// A wildcard method on either side still pairs the endpoints, but only an exact method match is
// reported as resolved: the wildcard pairing is a heuristic the caller may down-rank.
function apiContractEdgeFor(client: ApiEndpoint, server: ApiEndpoint): ApiContractEdge | undefined {
  const methodMatches =
    client.method === "ANY" || server.method === "ANY" || client.method === server.method;
  if (!methodMatches || client.path !== server.path) {
    return undefined;
  }
  return {
    client,
    server,
    confidence: client.method === server.method ? "resolved" : "heuristic",
  };
}

function collectApiContractEdgesForClient(
  client: ApiEndpoint,
  servers: readonly ApiEndpoint[],
  edges: ApiContractEdge[],
  control: StructuralExecutionControl,
): void {
  for (const server of servers) {
    if (structuralExecutionStopped(control)) break;
    const edge = apiContractEdgeFor(client, server);
    if (edge !== undefined) edges.push(edge);
  }
}

function linkApiContracts(
  endpoints: readonly ApiEndpoint[],
  control: StructuralExecutionControl,
): readonly ApiContractEdge[] {
  const servers = endpoints.filter((endpoint) => endpoint.role === "server");
  const clients = endpoints.filter((endpoint) => endpoint.role === "client");
  const edges: ApiContractEdge[] = [];
  for (const client of clients) {
    if (structuralExecutionStopped(control)) break;
    collectApiContractEdgesForClient(client, servers, edges, control);
  }
  return edges;
}

function normalizedDtoName(name: string): string {
  return name.toLowerCase().replace(/(?:dto|model|request|response|record)$/u, "");
}

function normalizedDtoFieldName(name: string): string {
  return name.replace(/[_-]/gu, "").toLowerCase();
}

function sharedDtoFields(
  sourceFields: readonly string[],
  targetFields: readonly string[],
): readonly string[] {
  const targetNormalized = new Set(targetFields.map(normalizedDtoFieldName));
  const seen = new Set<string>();
  const shared: string[] = [];
  for (const field of sourceFields) {
    const normalized = normalizedDtoFieldName(field);
    if (targetNormalized.has(normalized) && !seen.has(normalized)) {
      shared.push(field);
      seen.add(normalized);
    }
  }
  return shared;
}

// A DTO pair is only interesting across a scope and a language boundary: the same shape declared
// twice in one scope, or twice in one language, is a local duplicate rather than a contract. A
// normalized name match is authoritative; two or more shared fields is a heuristic pairing.
function dtoContractEdgeFor(source: CodeSymbol, target: CodeSymbol): DtoContractEdge | undefined {
  if (source.scopePath === target.scopePath || source.language === target.language) {
    return undefined;
  }
  const sharedFields = sharedDtoFields(source.fields, target.fields);
  const nameMatch = normalizedDtoName(source.name) === normalizedDtoName(target.name);
  if (!nameMatch && sharedFields.length < 2) {
    return undefined;
  }
  return {
    source,
    target,
    sharedFields,
    confidence: nameMatch ? "resolved" : "heuristic",
  };
}

interface IndexedDtoSymbol {
  readonly symbol: CodeSymbol;
  readonly index: number;
}

function dtoTargetsForLanguage(
  typed: readonly CodeSymbol[],
  language: CodeLanguage,
  cache: Map<CodeLanguage, readonly IndexedDtoSymbol[]>,
): readonly IndexedDtoSymbol[] {
  const cached = cache.get(language);
  if (cached !== undefined) return cached;
  const targets = typed.flatMap((symbol, index) =>
    symbol.language === language ? [] : [{ symbol, index }],
  );
  cache.set(language, targets);
  return targets;
}

function firstLaterDtoTarget(targets: readonly IndexedDtoSymbol[], sourceIndex: number): number {
  let low = 0;
  let high = targets.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    const target = targets[middle];
    if (target === undefined || target.index > sourceIndex) high = middle;
    else low = middle + 1;
  }
  return low;
}

// Retain source/target inventory order while excluding same-language pairs before the inner scan.
// Only later targets can emit an edge, so every eligible unordered pair is still emitted once.
function collectDtoContractEdgesFrom(
  source: CodeSymbol,
  sourceIndex: number,
  targets: readonly IndexedDtoSymbol[],
  edges: DtoContractEdge[],
  control: StructuralExecutionControl,
): void {
  for (let index = firstLaterDtoTarget(targets, sourceIndex); index < targets.length; index += 1) {
    if (structuralExecutionStopped(control)) break;
    const target = targets[index];
    if (target === undefined) continue;
    const edge = dtoContractEdgeFor(source, target.symbol);
    if (edge !== undefined) edges.push(edge);
  }
}

// Internal export for deterministic work-bound tests; absent from the public package surface.
export function linkDtoContracts(
  symbols: readonly CodeSymbol[],
  control: StructuralExecutionControl,
): readonly DtoContractEdge[] {
  const typed = symbols.filter((symbol) => symbol.fields.length > 0);
  const edges: DtoContractEdge[] = [];
  const targetsByLanguage = new Map<CodeLanguage, readonly IndexedDtoSymbol[]>();
  for (let i = 0; i < typed.length; i += 1) {
    if (structuralExecutionStopped(control)) break;
    const source = typed[i];
    if (source === undefined) continue;
    const targets = dtoTargetsForLanguage(typed, source.language, targetsByLanguage);
    collectDtoContractEdgesFrom(source, i, targets, edges, control);
  }
  return edges;
}

function cacheEntryFingerprint(
  scope: SearchScope,
  fs: WorkspaceFs,
  candidate: { readonly relativePath: string },
): string | undefined {
  const abs = resolveWithinWorkspace(scope.workspace.root, candidate.relativePath);
  try {
    const containedPath = assertContainedRealPath(
      fs,
      scope.workspace.root,
      abs,
      "code-intelligence cache fingerprint",
    );
    const stat = fs.stat(containedPath);
    if (
      typeof stat.fileIdentity !== "string" ||
      stat.fileIdentity.length === 0 ||
      typeof stat.mtimeNs !== "string" ||
      stat.mtimeNs.length === 0 ||
      typeof stat.ctimeNs !== "string" ||
      stat.ctimeNs.length === 0 ||
      stat.hardLinkCount !== 1
    ) {
      return undefined;
    }
    return JSON.stringify({
      containedPath,
      relativePath: candidate.relativePath,
      size: stat.size,
      fileIdentity: stat.fileIdentity,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
      hardLinkCount: stat.hardLinkCount,
    });
  } catch {
    return undefined;
  }
}

function cacheFingerprintFor(
  scope: SearchScope,
  limits: SearchLimits,
  fs: WorkspaceFs,
  candidates: readonly { readonly relativePath: string }[],
  candidateLimitReached: boolean,
  inputFileCount: number,
  control?: StructuralExecutionControl,
): string | undefined {
  const entries: string[] = [];
  for (const candidate of candidates) {
    if (control !== undefined && structuralExecutionStopped(control)) return undefined;
    const entry = cacheEntryFingerprint(scope, fs, candidate);
    if (entry === undefined) return undefined;
    entries.push(entry);
  }
  return JSON.stringify({
    root: scope.workspace.root,
    scope: scope.relativePaths,
    maxFilesScanned: limits.maxFilesScanned,
    maxBytesPerFileScanned: limits.maxBytesPerFileScanned,
    codeIndexMaxSourceBytes: CODE_INDEX_MAX_SOURCE_BYTES,
    candidateLimitReached,
    inputFileCount,
    files: entries,
  });
}

function memoryCacheKeyFor(fingerprint: string, fs: WorkspaceFs): string {
  return `${String(cacheIdForFs(fs))}:${fingerprint}`;
}

function rememberIndex(cacheKey: string, index: CodeIntelligenceIndex): void {
  indexCache.set(cacheKey, index);
  if (indexCache.size <= INDEX_CACHE_LIMIT) {
    return;
  }
  const oldest = indexCache.keys().next().value;
  if (typeof oldest === "string") {
    indexCache.delete(oldest);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function sourceReadCap(limits: SearchLimits): number {
  return Math.max(limits.maxBytesPerFileScanned, CODE_INDEX_MAX_SOURCE_BYTES);
}

function sourceText(
  scopePath: string,
  text: string,
  language: CodeLanguage,
  partial: boolean,
): SourceText {
  return { scopePath, text, language, partial };
}

function readOversizedSourcePrefix(
  scope: SearchScope,
  limits: SearchLimits,
  fs: WorkspaceFs,
  relativePath: string,
  language: CodeLanguage,
  assertSourceAllowed: InternalBuildDeps["assertSourceAllowed"],
): SourceText | undefined {
  try {
    const text = readWorkspaceFilePrefixForEvidence(
      scope.workspace,
      relativePath,
      sourceReadCap(limits),
      fs,
      assertSourceAllowed === undefined
        ? undefined
        : (): void => {
            assertSourceAllowed(relativePath);
          },
    );
    return text === undefined || text.length === 0
      ? undefined
      : sourceText(relativePath, text, language, true);
  } catch {
    return undefined;
  }
}

function readSource(
  scope: SearchScope,
  limits: SearchLimits,
  fs: WorkspaceFs,
  relativePath: string,
  language: CodeLanguage,
  readCompleteSource: InternalBuildDeps["readSource"],
  assertSourceAllowed: InternalBuildDeps["assertSourceAllowed"],
): SourceText {
  try {
    const text =
      readCompleteSource === undefined
        ? readWorkspaceFile(scope.workspace, relativePath, { maxBytes: sourceReadCap(limits) }, fs)
            .text
        : readCompleteSource(relativePath, sourceReadCap(limits));
    return sourceText(relativePath, text, language, false);
  } catch (error) {
    if (error instanceof FileTooLargeError) {
      const partial = readOversizedSourcePrefix(
        scope,
        limits,
        fs,
        relativePath,
        language,
        assertSourceAllowed,
      );
      if (partial !== undefined) {
        return partial;
      }
    }
    throw error;
  }
}

interface SourceReadTally {
  readonly files: SourceFile[];
  skipped: number;
  partiallyIndexed: number;
  truncated: boolean;
}

interface SourceReadArgs {
  readonly scope: SearchScope;
  readonly limits: SearchLimits;
  readonly fs: WorkspaceFs;
  readonly control: StructuralExecutionControl;
  readonly tally: SourceReadTally;
  readonly readCompleteSource: InternalBuildDeps["readSource"];
  readonly assertSourceAllowed: InternalBuildDeps["assertSourceAllowed"];
}

// "stop" ends the candidate walk because the execution deadline fired part-way through it; the
// tally carries the resulting truncation flag, so the caller only has to stop looping.
type CandidateReadOutcome = "continue" | "stop";

// A path the inventory does not index and a path with no known language are the same non-event:
// neither is read, neither is counted.
function indexableLanguageFor(scopePath: string): CodeLanguage | undefined {
  return isIndexable(scopePath) ? languageForPath(scopePath) : undefined;
}

function parseSourceFile(source: SourceText): SourceFile {
  const parser = parserKindForSource(source.scopePath, source.language);
  return {
    scopePath: source.scopePath,
    text: source.text,
    language: source.language,
    partial: source.partial,
    parser,
    syntaxTree: parser === "typescript-compiler-ast" ? parseTypescriptSource(source) : undefined,
  };
}

// Reading and parsing one candidate is the expensive step, so the deadline is checked on both
// sides of it: a stop observed before the file is recorded discards that file entirely, while a
// stop observed once it is recorded keeps it and truncates only the remaining candidates.
function recordCandidateSource(
  args: SourceReadArgs,
  relativePath: string,
  language: CodeLanguage,
): CandidateReadOutcome {
  const source = readSource(
    args.scope,
    args.limits,
    args.fs,
    relativePath,
    language,
    args.readCompleteSource,
    args.assertSourceAllowed,
  );
  if (structuralExecutionStopped(args.control)) {
    args.tally.truncated = true;
    return "stop";
  }
  if (source.partial) {
    args.tally.partiallyIndexed += 1;
  }
  args.tally.files.push(parseSourceFile(source));
  if (!structuralExecutionStopped(args.control)) {
    return "continue";
  }
  args.tally.truncated = true;
  return "stop";
}

// A candidate the index cannot use is dropped for free; one it could use but cannot read —
// oversized past the prefix fallback of readSource, vanished, or denied — is counted as skipped so
// that a single unreadable file never fails the whole inventory.
function readCandidateInto(args: SourceReadArgs, relativePath: string): CandidateReadOutcome {
  const language = indexableLanguageFor(relativePath);
  if (language === undefined) {
    return "continue";
  }
  try {
    return recordCandidateSource(args, relativePath, language);
  } catch {
    args.tally.skipped += 1;
    return "continue";
  }
}

function* readSources(
  scope: SearchScope,
  limits: SearchLimits,
  fs: WorkspaceFs,
  candidates: readonly { readonly relativePath: string }[],
  control: StructuralExecutionControl,
  readCompleteSource: InternalBuildDeps["readSource"],
  assertSourceAllowed: InternalBuildDeps["assertSourceAllowed"],
): Generator<"source", SourceReadTally, void> {
  const tally: SourceReadTally = { files: [], skipped: 0, partiallyIndexed: 0, truncated: false };
  const args: SourceReadArgs = {
    scope,
    limits,
    fs,
    control,
    tally,
    readCompleteSource,
    assertSourceAllowed,
  };
  for (const candidate of candidates) {
    if (structuralExecutionStopped(control)) {
      tally.truncated = true;
      break;
    }
    if (readCandidateInto(args, candidate.relativePath) === "stop") {
      break;
    }
    yield "source";
  }
  return tally;
}

function collectParserCoverage(files: readonly SourceFile[]): readonly CodeParserCoverage[] {
  const counts = new Map<CodeParserKind, number>();
  for (const file of files) {
    counts.set(file.parser, (counts.get(file.parser) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([parser, filesIndexed]) => ({ parser, filesIndexed }));
}

interface ControlledBuildState {
  truncated: boolean;
}

// This implementation-module export is intentionally absent from codeIntelligenceSurface.ts. It
// keeps the deadline acceptance boundary directly testable without exposing it as package API.
export function controlledBuild<T>(
  control: StructuralExecutionControl,
  state: ControlledBuildState,
  fallback: T,
  build: () => T,
): T {
  if (structuralExecutionStopped(control)) {
    state.truncated = true;
    return fallback;
  }
  const value = build();
  if (!structuralExecutionStopped(control)) return value;
  state.truncated = true;
  return fallback;
}

export function buildCodeIntelligenceIndex(
  scope: SearchScope,
  limits: SearchLimits,
  fs: WorkspaceFs,
  deps?: BuildDeps,
): CodeIntelligenceIndex {
  const executionControl =
    deps?.executionControl ??
    createStructuralExecutionControl(limits.elapsedMsMax, deps?.nowMs ?? Date.now, deps?.signal);
  return buildCodeIntelligenceIndexFromCandidates(
    scope,
    limits,
    fs,
    gatherCandidatesWithControl(scope, limits, fs, executionControl),
    { ...deps, executionControl },
  );
}

function preferredCodeSources<T extends { readonly relativePath: string }>(
  files: readonly T[],
  preferences: readonly string[] | undefined,
): readonly T[] {
  const available = new Set(files.map((file) => file.relativePath));
  const priority = new Map(
    [...new Set(preferences)]
      .filter((path) => available.has(path))
      .map((path, index) => [path, index]),
  );
  if (priority.size === 0) return files;
  return [...files].sort(
    (left, right) =>
      (priority.get(left.relativePath) ?? priority.size) -
      (priority.get(right.relativePath) ?? priority.size),
  );
}

// Internal owning-layer entry point for one request-scoped structural inventory. The public
// builder above deliberately keeps its established cold-call behaviour; the structural adapter
// request context calls this variant so concurrent adapter queries do not rediscover the same
// workspace before building an otherwise identical index.
export function buildCodeIntelligenceIndexFromCandidates(
  scope: SearchScope,
  limits: SearchLimits,
  fs: WorkspaceFs,
  candidateSet: CandidateSet,
  deps?: InternalBuildDeps,
): CodeIntelligenceIndex {
  const steps = codeIntelligenceBuildSteps(scope, limits, fs, candidateSet, deps);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

// Request-local callers already share one promise. Yield between bounded source batches and
// graph stages without splitting the index or weakening the descriptor/authority checks.
export function buildCodeIntelligenceIndexFromCandidatesAsync(
  scope: SearchScope,
  limits: SearchLimits,
  fs: WorkspaceFs,
  candidateSet: CandidateSet,
  deps?: InternalBuildDeps,
): Promise<CodeIntelligenceIndex> {
  const steps = codeIntelligenceBuildSteps(scope, limits, fs, candidateSet, deps);
  return new Promise(
    (resolve, reject: Parameters<ConstructorParameters<PromiseConstructor>[0]>[1]) => {
      const advance = (): void => {
        try {
          const step = advanceCodeIntelligenceBatch(steps);
          if (step.done) resolve(step.value);
          else setImmediate(advance);
        } catch (error) {
          if (error instanceof Error) reject(error);
          else reject(new Error("Code index build failed", { cause: error }));
        }
      };
      advance();
    },
  );
}

function advanceCodeIntelligenceBatch(
  steps: Generator<"source" | "stage", CodeIntelligenceIndex, void>,
): IteratorResult<"source" | "stage", CodeIntelligenceIndex> {
  let step = steps.next();
  for (let size = 1; !step.done && step.value !== "stage" && size < 32; size += 1) {
    step = steps.next();
  }
  return step;
}

// Keeps the longest prefix of the preference-ordered sources whose charged size fits the parsed
// source budget (#4456). A prefix, not a best fit, so a preferred file is never displaced by smaller
// later ones and the selection stays deterministic for the cache fingerprint.
function withinParsedSourceBudget<T extends { readonly sizeBytes: number }>(
  sources: readonly T[],
  perFileCap: number,
): { readonly files: readonly T[]; readonly truncated: boolean } {
  let charged = 0;
  for (const [index, source] of sources.entries()) {
    charged += Math.min(Math.max(0, source.sizeBytes), perFileCap);
    if (charged > CODE_INDEX_MAX_PARSED_SOURCE_BYTES) {
      return { files: sources.slice(0, index), truncated: true };
    }
  }
  return { files: sources, truncated: false };
}

function* codeIntelligenceBuildSteps(
  scope: SearchScope,
  limits: SearchLimits,
  fs: WorkspaceFs,
  candidateSet: CandidateSet,
  deps?: InternalBuildDeps,
): Generator<"source" | "stage", CodeIntelligenceIndex, void> {
  const executionControl =
    deps?.executionControl ??
    createStructuralExecutionControl(limits.elapsedMsMax, deps?.nowMs ?? Date.now, deps?.signal);
  // Resolver metadata is tiny but changes the meaning of many source imports. Reserve it inside
  // the existing file ceiling before filling the remaining slots with source files; otherwise a
  // large source set deterministically pushes every tsconfig/package/go.mod past the cap and turns
  // otherwise resolvable workspace edges into heuristics. Rank that reservation by the nearest
  // ancestor of a source guaranteed to remain inside the same cap, so unrelated manifests cannot
  // crowd out the selected source tree's resolver configuration.
  const sourceInputs = preferredCodeSources(
    candidateSet.files.filter((file) => isIndexable(file.relativePath)),
    deps?.preferredSourcePaths,
  );
  const metadataInputs = candidateSet.files.filter(
    (file) => !isIndexable(file.relativePath) && isImportResolverMetadataPath(file.relativePath),
  );
  const fileBudget = Math.max(0, limits.maxFilesScanned ?? candidateSet.files.length);
  const metadataCapacity = sourceInputs.length === 0 ? fileBudget : Math.floor(fileBudget / 2);
  const guaranteedSourceCapacity = fileBudget - metadataCapacity;
  const rankedMetadata = rankResolverMetadata(
    metadataInputs,
    sourceInputs.slice(0, guaranteedSourceCapacity),
  );
  const reservedMetadata = rankedMetadata.slice(0, metadataCapacity);
  const reservedPaths = new Set(reservedMetadata.map((file) => file.relativePath));
  const inputFiles = [
    ...reservedMetadata,
    ...sourceInputs,
    ...metadataInputs.filter((file) => !reservedPaths.has(file.relativePath)),
  ];
  const boundedInputs = limitCandidateSetForStructuralBuild(
    { ...candidateSet, files: inputFiles },
    limits,
    () => true,
  );
  const parsedSources = withinParsedSourceBudget(
    boundedInputs.files.filter((file) => isIndexable(file.relativePath)),
    sourceReadCap(limits),
  );
  const candidates = parsedSources.files;
  const resolverMetadata = boundedInputs.files.filter((file) =>
    isImportResolverMetadataPath(file.relativePath),
  );
  const fingerprint =
    deps?.disableCache === true
      ? undefined
      : cacheFingerprintFor(
          scope,
          limits,
          fs,
          boundedInputs.files,
          boundedInputs.truncated,
          inputFiles.length,
          executionControl,
        );
  const cacheKey = fingerprint === undefined ? undefined : memoryCacheKeyFor(fingerprint, fs);
  if (deps?.disableCache !== true && cacheKey !== undefined) {
    const cached = indexCache.get(cacheKey);
    if (cached !== undefined) {
      const confirmedFingerprint = cacheFingerprintFor(
        scope,
        limits,
        fs,
        boundedInputs.files,
        boundedInputs.truncated,
        inputFiles.length,
        executionControl,
      );
      if (confirmedFingerprint === fingerprint) {
        indexCache.delete(cacheKey);
        indexCache.set(cacheKey, cached);
        return cached;
      }
      indexCache.delete(cacheKey);
    }
  }
  const { files, skipped, partiallyIndexed, truncated } = yield* readSources(
    scope,
    limits,
    fs,
    candidates,
    executionControl,
    deps?.readSource,
    deps?.assertSourceAllowed,
  );
  yield "stage";
  const pathSet = new Set(files.map((file) => file.scopePath));
  const importResolver = collectTsImportResolverConfig(
    scope,
    fs,
    resolverMetadata,
    executionControl,
  );
  const buildState: ControlledBuildState = {
    truncated: truncated || importResolver.truncated,
  };
  yield "stage";
  const packageDependencies = controlledBuild(
    executionControl,
    buildState,
    [] as readonly PackageDependencyEdge[],
    () => linkPackageDependencies(importResolver.packages),
  );
  yield "stage";
  const imports = controlledBuild(
    executionControl,
    buildState,
    [] as readonly CodeImportEdge[],
    () => files.flatMap((file) => collectImportEdges(file, pathSet, importResolver)),
  );
  yield "stage";
  const symbols = controlledBuild(executionControl, buildState, [] as readonly CodeSymbol[], () =>
    files.flatMap((file) => collectSymbols(file)),
  );
  yield "stage";
  const reExports = controlledBuild(
    executionControl,
    buildState,
    [] as readonly TypescriptReExportBinding[],
    () => files.flatMap((file) => collectTypescriptReExportBindings(file, imports)),
  );
  yield "stage";
  const defaultExports = controlledBuild(
    executionControl,
    buildState,
    [] as readonly TypescriptDefaultExport[],
    () => files.flatMap((file) => collectTypescriptDefaultExports(file)),
  );
  yield "stage";
  const reExportResolver = buildTypescriptReExportResolverContext(
    reExports,
    defaultExports,
    symbols,
    files,
    executionControl,
    certifiedModuleImportsByFile(imports, pathSet, importResolver, executionControl),
  );
  yield "stage";
  const importBindings = controlledBuild(
    executionControl,
    buildState,
    [] as readonly CodeImportBinding[],
    () =>
      files.flatMap((file) =>
        file.syntaxTree === undefined
          ? collectPolyglotImportBindings(file, imports)
          : collectTypescriptImportBindings(file, imports, reExportResolver),
      ),
  );
  yield "stage";
  const calls = controlledBuild(executionControl, buildState, [] as readonly CodeCallEdge[], () =>
    collectCalls(files, symbols, imports, importBindings),
  );
  yield "stage";
  const references = controlledBuild(
    executionControl,
    buildState,
    [] as readonly CodeReferenceEdge[],
    () => collectReferences(files, symbols, importBindings),
  );
  yield "stage";
  const endpoints = controlledBuild(
    executionControl,
    buildState,
    [] as readonly ApiEndpoint[],
    () => files.flatMap((file) => collectEndpoints(file)),
  );
  yield "stage";
  const apiContracts = controlledBuild(
    executionControl,
    buildState,
    [] as readonly ApiContractEdge[],
    () => linkApiContracts(endpoints, executionControl),
  );
  yield "stage";
  const dtoContracts = controlledBuild(
    executionControl,
    buildState,
    [] as readonly DtoContractEdge[],
    () => linkDtoContracts(symbols, executionControl),
  );
  yield "stage";
  if (structuralExecutionStopped(executionControl)) buildState.truncated = true;
  const index: CodeIntelligenceIndex = {
    imports,
    symbols,
    calls,
    references,
    endpoints,
    apiContracts,
    dtoContracts,
    packageDependencies,
    filesIndexed: files.length,
    filesSkipped: skipped + importResolver.filesSkipped,
    filesPartiallyIndexed: partiallyIndexed,
    candidateLimitReached:
      boundedInputs.truncated || parsedSources.truncated || buildState.truncated,
    parsedSourceBudgetReached: parsedSources.truncated,
    parserCoverage: collectParserCoverage(files),
  };
  if (
    deps?.disableCache !== true &&
    fingerprint !== undefined &&
    skipped === 0 &&
    importResolver.filesSkipped === 0 &&
    !buildState.truncated
  ) {
    const postBuildFingerprint = cacheFingerprintFor(
      scope,
      limits,
      fs,
      boundedInputs.files,
      boundedInputs.truncated,
      inputFiles.length,
      executionControl,
    );
    if (postBuildFingerprint === fingerprint) {
      rememberIndex(memoryCacheKeyFor(postBuildFingerprint, fs), index);
    }
  }
  return index;
}

function queryTerms(query: RetrievalQuery): readonly string[] {
  if (query.kind === "exact-symbol") {
    return [query.caseSensitive ? query.text : query.text.toLowerCase()];
  }
  return expandedQueryTerms(query.text, query.caseSensitive).filter(
    (term) => !STRUCTURAL_NL_STOP_TERMS.has(term.toLowerCase()),
  );
}

const STRUCTURAL_NL_STOP_TERMS: ReadonlySet<string> = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "does",
  "for",
  "from",
  "how",
  "in",
  "is",
  "of",
  "on",
  "or",
  "the",
  "to",
  "what",
  "where",
  "which",
  "who",
  "why",
  "with",
]);

function structuralTextTokenSet(haystack: string, caseSensitive: boolean): ReadonlySet<string> {
  const tokens = new Set<string>();
  for (const rawToken of haystack.split(/[^A-Za-z0-9_$@]+/u)) {
    if (rawToken.length === 0) {
      continue;
    }
    tokens.add(caseSensitive ? rawToken : rawToken.toLowerCase());
    for (const part of rawToken.split(/(?<=[a-z0-9])(?=[A-Z])/u)) {
      if (part.length > 0) {
        tokens.add(caseSensitive ? part : part.toLowerCase());
      }
    }
  }
  return tokens;
}

function looksStructuralPathTerm(term: string): boolean {
  return /[./:@_-]/u.test(term);
}

function includesAny(haystack: string, terms: readonly string[], query: RetrievalQuery): boolean {
  const value = query.caseSensitive ? haystack : haystack.toLowerCase();
  if (query.kind === "exact-symbol") {
    return terms.some((term) => value.includes(term));
  }
  const tokens = structuralTextTokenSet(haystack, query.caseSensitive);
  return terms.some((term) => {
    const normalizedTerm = query.caseSensitive ? term : term.toLowerCase();
    return looksStructuralPathTerm(normalizedTerm)
      ? value.includes(normalizedTerm)
      : tokens.has(normalizedTerm);
  });
}

function edgeEndpoint(
  scopePath: string,
  lineRangeValue: LineRange | undefined,
  symbol?: string,
): EvidenceEdge["source"] {
  return {
    scopePath,
    lineRange: lineRangeValue,
    symbol,
  };
}

function buildEdgeAtom(inputs: {
  readonly scopeId: string;
  readonly scopePath: string;
  readonly lineRange: LineRange | undefined;
  readonly query: RetrievalQuery;
  readonly nowMs: number;
  readonly score: number;
  readonly edge: EvidenceEdge;
}): EvidenceAtom {
  return buildAtom({
    scopeId: inputs.scopeId,
    scopePath: inputs.scopePath,
    lineRange: inputs.lineRange,
    provenanceKind: "structural",
    tool: "code-intelligence-index",
    queryFingerprint: queryFingerprint(inputs.query),
    edge: inputs.edge,
    score: inputs.score,
    emittedAtMs: inputs.nowMs,
  });
}

function importEdgeScore(query: RetrievalQuery, item: CodeImportEdge): number {
  const exactMatch =
    query.kind === "exact-symbol" &&
    (query.caseSensitive
      ? item.specifier === query.text
      : item.specifier.toLowerCase() === query.text.toLowerCase());
  if (exactMatch) {
    return 1.0;
  }
  return item.confidence === "resolved" ? 0.95 : 0.7;
}

function importEdgeAtom(
  scope: SearchScope,
  query: RetrievalQuery,
  nowMs: number,
  item: CodeImportEdge,
  score = importEdgeScore(query, item),
): EvidenceAtom {
  const targetPath = item.targetPath ?? item.importerPath;
  const kind: EvidenceEdgeKind = item.kind;
  return buildEdgeAtom({
    scopeId: scope.scopeId,
    scopePath: item.importerPath,
    lineRange: lineRange(item.importerLine),
    query,
    nowMs,
    score,
    edge: {
      kind,
      source: edgeEndpoint(item.importerPath, lineRange(item.importerLine)),
      target: edgeEndpoint(targetPath, undefined, item.specifier),
      label: item.specifier,
      confidence: item.confidence,
    },
  });
}

function symbolScore(): number {
  return 0.86;
}

function symbolAtom(
  scope: SearchScope,
  query: RetrievalQuery,
  nowMs: number,
  item: CodeSymbol,
  score = symbolScore(),
): EvidenceAtom {
  return buildEdgeAtom({
    scopeId: scope.scopeId,
    scopePath: item.scopePath,
    lineRange: item.lineRange,
    query,
    nowMs,
    score,
    edge: {
      kind: "definition",
      source: edgeEndpoint(item.scopePath, item.lineRange, item.name),
      target: edgeEndpoint(item.scopePath, item.lineRange, item.name),
      label: `${item.kind}:${item.name}`,
      confidence: "resolved",
    },
  });
}

function callScore(item: CodeCallEdge): number {
  return item.confidence === "resolved" ? 0.9 : 0.74;
}

function callAtom(
  scope: SearchScope,
  query: RetrievalQuery,
  nowMs: number,
  item: CodeCallEdge,
  score = callScore(item),
): EvidenceAtom {
  return buildEdgeAtom({
    scopeId: scope.scopeId,
    scopePath: item.callerPath,
    lineRange: lineRange(item.callerLine),
    query,
    nowMs,
    score,
    edge: {
      kind: "call",
      source: edgeEndpoint(item.callerPath, lineRange(item.callerLine)),
      target: edgeEndpoint(item.targetPath, item.targetLineRange, item.targetName),
      label:
        item.calleeName === item.targetName
          ? item.targetName
          : `${item.calleeName}->${item.targetName}`,
      confidence: item.confidence,
    },
  });
}

function referenceScore(item: CodeReferenceEdge): number {
  return item.confidence === "resolved" ? 0.88 : 0.72;
}

function referenceAtom(
  scope: SearchScope,
  query: RetrievalQuery,
  nowMs: number,
  item: CodeReferenceEdge,
  score = referenceScore(item),
): EvidenceAtom {
  return buildEdgeAtom({
    scopeId: scope.scopeId,
    scopePath: item.referencerPath,
    lineRange: item.referenceLineRange,
    query,
    nowMs,
    score,
    edge: {
      kind: "reference",
      source: edgeEndpoint(item.referencerPath, item.referenceLineRange, item.referenceName),
      target: edgeEndpoint(item.targetPath, item.targetLineRange, item.targetName),
      label:
        item.referenceName === item.targetName
          ? item.targetName
          : `${item.referenceName}->${item.targetName}`,
      confidence: item.confidence,
    },
  });
}

function apiContractScore(item: ApiContractEdge): number {
  return item.confidence === "resolved" ? 0.98 : 0.83;
}

function apiContractAtom(
  scope: SearchScope,
  query: RetrievalQuery,
  nowMs: number,
  item: ApiContractEdge,
  score = apiContractScore(item),
): EvidenceAtom {
  return buildEdgeAtom({
    scopeId: scope.scopeId,
    scopePath: item.client.scopePath,
    lineRange: item.client.lineRange,
    query,
    nowMs,
    score,
    edge: {
      kind: "api-contract",
      source: edgeEndpoint(
        item.client.scopePath,
        item.client.lineRange,
        `${item.client.method} ${item.client.path}`,
      ),
      target: edgeEndpoint(
        item.server.scopePath,
        item.server.lineRange,
        `${item.server.method} ${item.server.path}`,
      ),
      label: `${item.client.method} ${item.client.path}`,
      confidence: item.confidence,
    },
  });
}

function dtoContractScore(item: DtoContractEdge): number {
  return item.confidence === "resolved" ? 0.88 : 0.76;
}

function dtoContractAtom(
  scope: SearchScope,
  query: RetrievalQuery,
  nowMs: number,
  item: DtoContractEdge,
  score = dtoContractScore(item),
): EvidenceAtom {
  return buildEdgeAtom({
    scopeId: scope.scopeId,
    scopePath: item.source.scopePath,
    lineRange: item.source.lineRange,
    query,
    nowMs,
    score,
    edge: {
      kind: "dto-contract",
      source: edgeEndpoint(item.source.scopePath, item.source.lineRange, item.source.name),
      target: edgeEndpoint(item.target.scopePath, item.target.lineRange, item.target.name),
      label: item.sharedFields.length > 0 ? item.sharedFields.join(",") : item.source.name,
      confidence: item.confidence,
    },
  });
}

function packageDependencyScore(item: PackageDependencyEdge): number {
  return item.confidence === "resolved" ? 0.9 : 0.72;
}

function packageDependencyAtom(
  scope: SearchScope,
  query: RetrievalQuery,
  nowMs: number,
  item: PackageDependencyEdge,
  score = packageDependencyScore(item),
): EvidenceAtom {
  return buildEdgeAtom({
    scopeId: scope.scopeId,
    scopePath: item.sourcePath,
    lineRange: undefined,
    query,
    nowMs,
    score,
    edge: {
      kind: "package-dependency",
      source: edgeEndpoint(item.sourcePath, undefined, item.sourcePackage),
      target: edgeEndpoint(item.targetPath, undefined, item.targetPackage),
      label: `${item.sourcePackage} -> ${item.targetPackage} (${item.dependencyKind})`,
      confidence: item.confidence,
    },
  });
}

interface GraphSeed {
  readonly scopePath: string;
  readonly symbol?: string | undefined;
  readonly depth: number;
  readonly score: number;
}

function compareEvidenceAtoms(a: EvidenceAtom, b: EvidenceAtom): number {
  return b.score - a.score || compareEvidencePosition(a, b);
}

function graphSeedKey(scopePath: string, symbol: string | undefined): string {
  return `${scopePath}\0${symbol ?? ""}`;
}

function isIdentifierSymbol(symbol: string): boolean {
  return /^[A-Za-z_$][\w$]*$/u.test(symbol);
}

function pushGraphSeed(
  queue: GraphSeed[],
  seen: Set<string>,
  scopePath: string,
  symbol: string | undefined,
  depth: number,
  score: number,
): void {
  if (depth > GRAPH_NEIGHBOR_DEPTH_LIMIT) {
    return;
  }
  const key = graphSeedKey(scopePath, symbol);
  if (seen.has(key)) {
    return;
  }
  seen.add(key);
  queue.push(
    symbol === undefined ? { scopePath, depth, score } : { scopePath, symbol, depth, score },
  );
}

function pushEndpointGraphSeeds(
  queue: GraphSeed[],
  seen: Set<string>,
  endpoint: EvidenceEdgeEndpoint,
  depth: number,
  score: number,
): void {
  pushGraphSeed(queue, seen, endpoint.scopePath, undefined, depth, score);
  if (endpoint.symbol !== undefined && isIdentifierSymbol(endpoint.symbol)) {
    pushGraphSeed(queue, seen, endpoint.scopePath, endpoint.symbol, depth, score);
  }
}

function graphNeighborScore(seed: GraphSeed, defaultScore: number): number {
  return Math.max(0.01, Math.min(defaultScore, seed.score * GRAPH_NEIGHBOR_SCORE_DECAY));
}

function seedMatchesSymbol(seed: GraphSeed, scopePath: string, symbol: string): boolean {
  return seed.scopePath === scopePath && (seed.symbol === undefined || seed.symbol === symbol);
}

function seedMatchesEndpoint(seed: GraphSeed, endpoint: EvidenceEdgeEndpoint): boolean {
  return (
    seed.scopePath === endpoint.scopePath &&
    (seed.symbol === undefined || endpoint.symbol === seed.symbol)
  );
}

function seedMatchesImport(seed: GraphSeed, edge: CodeImportEdge): boolean {
  return (
    seed.scopePath === edge.importerPath ||
    seed.scopePath === edge.targetPath ||
    (seed.symbol !== undefined && seed.symbol === edge.specifier)
  );
}

function seedMatchesCall(seed: GraphSeed, edge: CodeCallEdge): boolean {
  return (
    seedMatchesSymbol(seed, edge.callerPath, edge.calleeName) ||
    seedMatchesSymbol(seed, edge.targetPath, edge.targetName)
  );
}

function seedMatchesReference(seed: GraphSeed, edge: CodeReferenceEdge): boolean {
  return (
    seedMatchesSymbol(seed, edge.referencerPath, edge.referenceName) ||
    seedMatchesSymbol(seed, edge.targetPath, edge.targetName)
  );
}

function seedMatchesApiContract(seed: GraphSeed, edge: ApiContractEdge): boolean {
  return (
    seedMatchesEndpoint(
      seed,
      edgeEndpoint(
        edge.client.scopePath,
        edge.client.lineRange,
        `${edge.client.method} ${edge.client.path}`,
      ),
    ) ||
    seedMatchesEndpoint(
      seed,
      edgeEndpoint(
        edge.server.scopePath,
        edge.server.lineRange,
        `${edge.server.method} ${edge.server.path}`,
      ),
    )
  );
}

function seedMatchesDtoContract(seed: GraphSeed, edge: DtoContractEdge): boolean {
  return (
    seedMatchesSymbol(seed, edge.source.scopePath, edge.source.name) ||
    seedMatchesSymbol(seed, edge.target.scopePath, edge.target.name)
  );
}

function seedMatchesPackageDependency(seed: GraphSeed, edge: PackageDependencyEdge): boolean {
  return (
    seedMatchesSymbol(seed, edge.sourcePath, edge.sourcePackage) ||
    seedMatchesSymbol(seed, edge.targetPath, edge.targetPackage)
  );
}

interface GraphExpansionContext {
  readonly scope: SearchScope;
  readonly query: RetrievalQuery;
  readonly nowMs: number;
  readonly index: CodeIntelligenceIndex;
  readonly expanded: EvidenceAtom[];
  readonly seenAtoms: Set<string>;
  readonly queue: GraphSeed[];
  readonly seenSeeds: Set<string>;
  readonly seenSymbols: Set<CodeSymbol>;
}

function graphSeedQueue(directAtoms: readonly EvidenceAtom[], seenSeeds: Set<string>): GraphSeed[] {
  const queue: GraphSeed[] = [];
  const seedAtoms = [...directAtoms]
    .sort(compareEvidenceAtoms)
    .slice(0, GRAPH_NEIGHBOR_SEED_ATOM_LIMIT);
  for (const atom of seedAtoms) {
    if (atom.edge === undefined) {
      pushGraphSeed(queue, seenSeeds, atom.scopePath, undefined, 1, atom.score);
    } else if (atom.edge.kind === "import" || atom.edge.kind === "export") {
      if (atom.edge.target.scopePath !== atom.edge.source.scopePath) {
        pushEndpointGraphSeeds(queue, seenSeeds, atom.edge.target, 1, atom.score);
      }
    } else {
      pushEndpointGraphSeeds(queue, seenSeeds, atom.edge.source, 1, atom.score);
      pushEndpointGraphSeeds(queue, seenSeeds, atom.edge.target, 1, atom.score);
    }
  }
  return queue;
}

function pushGraphNeighbor(
  context: GraphExpansionContext,
  atom: EvidenceAtom,
  nextDepth: number,
): void {
  if (
    context.expanded.length >= GRAPH_NEIGHBOR_ATOM_LIMIT ||
    context.seenAtoms.has(atom.stableId)
  ) {
    return;
  }
  context.seenAtoms.add(atom.stableId);
  context.expanded.push(atom);
  if (atom.edge !== undefined) {
    pushEndpointGraphSeeds(
      context.queue,
      context.seenSeeds,
      atom.edge.source,
      nextDepth,
      atom.score,
    );
    pushEndpointGraphSeeds(
      context.queue,
      context.seenSeeds,
      atom.edge.target,
      nextDepth,
      atom.score,
    );
  }
}

function expandImportNeighbors(
  context: GraphExpansionContext,
  seed: GraphSeed,
  nextDepth: number,
): void {
  for (const item of context.index.imports) {
    if (item.targetPath === undefined || !seedMatchesImport(seed, item)) continue;
    pushGraphNeighbor(
      context,
      importEdgeAtom(
        context.scope,
        context.query,
        context.nowMs,
        item,
        graphNeighborScore(seed, importEdgeScore(context.query, item)),
      ),
      nextDepth,
    );
  }
}

function expandSymbolNeighbors(
  context: GraphExpansionContext,
  seed: GraphSeed,
  nextDepth: number,
): void {
  for (const item of context.index.symbols) {
    if (context.seenSymbols.has(item) || !seedMatchesSymbol(seed, item.scopePath, item.name))
      continue;
    context.seenSymbols.add(item);
    pushGraphNeighbor(
      context,
      symbolAtom(
        context.scope,
        context.query,
        context.nowMs,
        item,
        graphNeighborScore(seed, symbolScore()),
      ),
      nextDepth,
    );
  }
}

function expandCallNeighbors(
  context: GraphExpansionContext,
  seed: GraphSeed,
  nextDepth: number,
): void {
  for (const item of context.index.calls) {
    if (!seedMatchesCall(seed, item)) continue;
    pushGraphNeighbor(
      context,
      callAtom(
        context.scope,
        context.query,
        context.nowMs,
        item,
        graphNeighborScore(seed, callScore(item)),
      ),
      nextDepth,
    );
  }
}

function expandReferenceNeighbors(
  context: GraphExpansionContext,
  seed: GraphSeed,
  nextDepth: number,
): void {
  for (const item of context.index.references) {
    if (!seedMatchesReference(seed, item)) continue;
    pushGraphNeighbor(
      context,
      referenceAtom(
        context.scope,
        context.query,
        context.nowMs,
        item,
        graphNeighborScore(seed, referenceScore(item)),
      ),
      nextDepth,
    );
  }
}

function expandApiContractNeighbors(
  context: GraphExpansionContext,
  seed: GraphSeed,
  nextDepth: number,
): void {
  for (const item of context.index.apiContracts) {
    if (!seedMatchesApiContract(seed, item)) continue;
    pushGraphNeighbor(
      context,
      apiContractAtom(
        context.scope,
        context.query,
        context.nowMs,
        item,
        graphNeighborScore(seed, apiContractScore(item)),
      ),
      nextDepth,
    );
  }
}

function expandDtoContractNeighbors(
  context: GraphExpansionContext,
  seed: GraphSeed,
  nextDepth: number,
): void {
  for (const item of context.index.dtoContracts) {
    if (!seedMatchesDtoContract(seed, item)) continue;
    pushGraphNeighbor(
      context,
      dtoContractAtom(
        context.scope,
        context.query,
        context.nowMs,
        item,
        graphNeighborScore(seed, dtoContractScore(item)),
      ),
      nextDepth,
    );
  }
}

function expandPackageDependencyNeighbors(
  context: GraphExpansionContext,
  seed: GraphSeed,
  nextDepth: number,
): void {
  for (const item of context.index.packageDependencies) {
    if (!seedMatchesPackageDependency(seed, item)) continue;
    pushGraphNeighbor(
      context,
      packageDependencyAtom(
        context.scope,
        context.query,
        context.nowMs,
        item,
        graphNeighborScore(seed, packageDependencyScore(item)),
      ),
      nextDepth,
    );
  }
}

function expandGraphSeed(context: GraphExpansionContext, seed: GraphSeed): void {
  const nextDepth = seed.depth + 1;
  expandImportNeighbors(context, seed, nextDepth);
  expandSymbolNeighbors(context, seed, nextDepth);
  expandCallNeighbors(context, seed, nextDepth);
  expandReferenceNeighbors(context, seed, nextDepth);
  expandApiContractNeighbors(context, seed, nextDepth);
  expandDtoContractNeighbors(context, seed, nextDepth);
  expandPackageDependencyNeighbors(context, seed, nextDepth);
}

function expandGraphNeighborhood(
  scope: SearchScope,
  query: RetrievalQuery,
  nowMs: number,
  index: CodeIntelligenceIndex,
  directAtoms: readonly EvidenceAtom[],
  seenSymbols: Set<CodeSymbol>,
): readonly EvidenceAtom[] {
  const expanded: EvidenceAtom[] = [];
  const seenAtoms = new Set(directAtoms.map((atom) => atom.stableId));
  const seenSeeds = new Set<string>();
  const queue = graphSeedQueue(directAtoms, seenSeeds);
  const context = {
    scope,
    query,
    nowMs,
    index,
    expanded,
    seenAtoms,
    queue,
    seenSeeds,
    seenSymbols,
  };
  let cursor = 0;
  while (cursor < queue.length && expanded.length < GRAPH_NEIGHBOR_ATOM_LIMIT) {
    const seed = queue[cursor];
    cursor += 1;
    if (seed === undefined || seed.depth > GRAPH_NEIGHBOR_DEPTH_LIMIT) continue;
    expandGraphSeed(context, seed);
  }
  return expanded;
}

function matchingAtoms<T>(
  items: readonly T[],
  terms: readonly string[],
  query: RetrievalQuery,
  textFor: (item: T) => string,
  atomFor: (item: T) => EvidenceAtom,
): readonly EvidenceAtom[] {
  const atoms: EvidenceAtom[] = [];
  for (const item of items) {
    if (includesAny(textFor(item), terms, query)) atoms.push(atomFor(item));
  }
  return atoms;
}

export function queryCodeIntelligenceIndex(
  scope: SearchScope,
  query: RetrievalQuery,
  index: CodeIntelligenceIndex,
  nowMs: number,
): readonly EvidenceAtom[] {
  const terms = queryTerms(query);
  // A symbol atom has the same stable identity in direct and neighbor projections. Retain only
  // record references for this query so expansion does not rebuild atoms it will discard.
  const seenSymbols = new Set<CodeSymbol>();
  const atoms: EvidenceAtom[] = [
    ...matchingAtoms(
      index.imports,
      terms,
      query,
      (item) => `${item.specifier} ${item.importerPath} ${item.targetPath ?? ""}`,
      (item) => importEdgeAtom(scope, query, nowMs, item),
    ),
    ...matchingAtoms(
      index.symbols,
      terms,
      query,
      (item) => `${item.name} ${item.scopePath} ${item.fields.join(" ")}`,
      (item) => {
        seenSymbols.add(item);
        return symbolAtom(scope, query, nowMs, item);
      },
    ),
    ...matchingAtoms(
      index.calls,
      terms,
      query,
      (item) => `${item.calleeName} ${item.targetName} ${item.callerPath} ${item.targetPath}`,
      (item) => callAtom(scope, query, nowMs, item),
    ),
    ...matchingAtoms(
      index.references,
      terms,
      query,
      (item) =>
        `${item.referenceName} ${item.targetName} ${item.referencerPath} ${item.targetPath}`,
      (item) => referenceAtom(scope, query, nowMs, item),
    ),
    ...matchingAtoms(
      index.apiContracts,
      terms,
      query,
      (item) =>
        `${item.client.method} ${item.client.path} ${item.client.scopePath} ${item.server.scopePath}`,
      (item) => apiContractAtom(scope, query, nowMs, item),
    ),
    ...matchingAtoms(
      index.dtoContracts,
      terms,
      query,
      (item) =>
        `${item.source.name} ${item.target.name} ${item.sharedFields.join(" ")} ${item.source.scopePath} ${item.target.scopePath}`,
      (item) => dtoContractAtom(scope, query, nowMs, item),
    ),
    ...matchingAtoms(
      index.packageDependencies,
      terms,
      query,
      (item) =>
        `${item.sourcePackage} ${item.targetPackage} ${item.dependencyKind} ${item.sourcePath} ${item.targetPath}`,
      (item) => packageDependencyAtom(scope, query, nowMs, item),
    ),
  ];
  atoms.push(...expandGraphNeighborhood(scope, query, nowMs, index, atoms, seenSymbols));
  const deduped = new Map<string, EvidenceAtom>();
  atoms.sort(compareEvidenceAtoms);
  for (const atom of atoms) {
    if (deduped.has(atom.stableId)) {
      continue;
    }
    deduped.set(atom.stableId, atom);
  }
  return [...deduped.values()];
}

export function lookupCodeIntelligenceAtoms(
  scope: SearchScope,
  query: RetrievalQuery,
  limits: SearchLimits,
  fs: WorkspaceFs,
  deps?: BuildDeps,
): readonly EvidenceAtom[] {
  const nowMs = deps?.nowMs ?? Date.now;
  const index = buildCodeIntelligenceIndex(scope, limits, fs, deps);
  return queryCodeIntelligenceIndex(scope, query, index, nowMs()).slice(
    0,
    Math.min(limits.maxMatchesReturned, query.maxResults),
  );
}
