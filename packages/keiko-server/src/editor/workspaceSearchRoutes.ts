import type {
  RetrievalQuery,
  WorkspaceReplaceApplyConflict,
  WorkspaceReplaceApplyFile,
  WorkspaceReplaceApplyRequest,
  WorkspaceReplaceApplyResponse,
  WorkspaceReplacePreviewEdit,
  WorkspaceReplacePreviewFileEdit,
  WorkspaceReplacePreviewRequest,
  WorkspaceReplacePreviewResponse,
  WorkspaceSearchRequest,
  WorkspaceSearchResponse,
  WorkspaceSymbolSearchRequest,
  WorkspaceSymbolSearchResponse,
  WorkspaceSymbolSearchResult,
} from "@oscharko-dev/keiko-contracts";
import { computeLineStarts, lineContentEnd } from "@oscharko-dev/keiko-contracts/line-offsets";
import {
  compileSafeWorkspaceSearchRegex,
  validateWorkspaceReplaceApplyRequest,
  validateWorkspaceReplacePreviewRequest,
  validateWorkspaceSearchRequest,
  validateWorkspaceSymbolSearchRequest,
  WORKSPACE_REPLACE_APPLY_MAX_BODY_BYTES,
  WORKSPACE_REPLACE_MAX_RESULT_BYTES,
  WORKSPACE_REPLACE_PREVIEW_MAX_BODY_BYTES,
} from "@oscharko-dev/keiko-contracts/runtime/workspace-search";
import {
  DEFAULT_SEARCH_LIMITS,
  FileTooLargeError,
  PathDeniedError,
  RepoSearchInvalidQueryError,
  RepoSearchInvalidRangeError,
  RepoSearchUnsupportedFileError,
  buildSymbolGraph,
  detectWorkspaceAt,
  readExcerpt,
  searchText,
  type SymbolGraphRecord,
  type SearchScope,
  type WorkspaceFs,
} from "@oscharko-dev/keiko-workspace";
// The editor lane's UNREDACTED read (see keiko-workspace/src/editorRead.ts). Workspace search &
// replace is editor-owned and NON-evidence: it must derive its match coordinates, its base-content
// hash, and its replacement text from the same RAW bytes the `keiko-tools` write preflight reads.
// The evidence-redacted `readWorkspaceFile` on the package barrel produced edits whose `-` lines
// never matched the file, so every replace touching a file with secret-shaped text (a
// token/password/api_key assignment, a Bearer header, URL userinfo, a phone number, an IBAN, a PEM
// header) failed as a false write-conflict and wrote nothing. Nothing here reaches evidence: the
// search and apply responses are wrapped in the live-payload redactor before they leave the BFF,
// and the replace-preview response is browser-only round-trip data that must stay byte-exact — see
// the boundary note above `handleEditorWorkspaceReplacePreview`.
import { readWorkspaceFileForEditing } from "@oscharko-dev/keiko-workspace/internal/editor-read";
import {
  applyPatch,
  PATCH_SOURCE_MAX_FILE_BYTES,
  validatePatch,
  type PatchLimits,
} from "@oscharko-dev/keiko-tools";
import {
  createContainedNodeWorkspaceWriter,
  type WorkspaceWriter,
} from "@oscharko-dev/keiko-tools/internal/writer";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { errorBody, type RouteContext, type RouteResult } from "../routes.js";
import type { UiHandlerDeps } from "../deps.js";
import {
  FilesError,
  readJsonObject,
  requestRootAccessResolver,
  resolveRequestRoot,
  runFilesHandler,
  runHumanWriteOrBusy,
} from "../files.js";
import type { WorkspaceRootAccess } from "../task-workspace/workspace-root-access.js";
import { DENIED_MESSAGE, pathIsDenied } from "../files-deny.js";
import { clientAbortSignal } from "./languageRoutes.js";
import {
  recordWorkspaceReplaceApplied,
  recordWorkspaceReplacePreviewed,
} from "./workspaceReplaceEvidence.js";

const MAX_WORKSPACE_SEARCH_BODY_BYTES = 64 * 1024;
// A single valid result can take 24 MiB after JSON escaping. Leave room for its edit ranges
// and bound the whole response, including dense deletions whose result text can be empty.
const MAX_REPLACE_PREVIEW_BYTES = 32 * 1024 * 1024;
const WORKSPACE_SEARCH_SCOPE_ID = "editor-workspace-search";
const WORKSPACE_SEARCH_SNIPPET_BYTES = 8 * 1024;
// `renderFullFileModifyDiff` renders the entire file as one modify hunk (every original line as
// `-`, every new line as `+`), and `keiko-tools`' DEFAULT_PATCH_LIMITS would reject a real,
// moderately-sized source file even for a single-word replacement. This override keeps the same
// governed, bounded preflight (still fails closed, still routes through validatePatch/applyPatch)
// but sizes it to what a preview may propose, so neither bound below refuses a file `planReplace`
// accepted: the largest file the search reads plus the largest result, each rendered line gaining a
// marker and a line break (at most twice the bytes), and a header that names the path twice. A
// changed line takes at least two bytes, so the line bound follows from the bytes.
const REPLACE_PREFLIGHT_MAX_BYTES =
  2 * (DEFAULT_SEARCH_LIMITS.maxBytesPerFileScanned + WORKSPACE_REPLACE_MAX_RESULT_BYTES) + 16_384;
const REPLACE_APPLY_PREFLIGHT_LIMITS: PatchLimits = {
  maxPatchBytes: REPLACE_PREFLIGHT_MAX_BYTES,
  maxChangedLines: REPLACE_PREFLIGHT_MAX_BYTES / 2,
  maxFilesChanged: 1,
};
// Every workspace read AND every match this route computes runs on the editor lane, so the line and
// column coordinates it reports address the real file. `searchText`/`readExcerpt` default to the
// redacted evidence lane; passing this makes the choice explicit at each call site.
const EDITOR_SEARCH_LANE = { contentLane: "editor" } as const;
const EDITOR_READ_OPTIONS = { maxBytes: DEFAULT_SEARCH_LIMITS.maxBytesPerFileScanned } as const;
const PREFLIGHT_WRITER: WorkspaceWriter = {
  writeFileUtf8: () => undefined,
  mkdirp: () => undefined,
  remove: () => undefined,
  rename: () => undefined,
};

function isRouteResult(value: unknown): value is RouteResult {
  return typeof value === "object" && value !== null && "status" in value && "body" in value;
}

function invalidRequest(message: string): RouteResult {
  return { status: 400, body: errorBody("INVALID_REQUEST", message) };
}

function rootFieldOf(body: Record<string, unknown>): string | null {
  return typeof body.root === "string" ? body.root : null;
}

function buildSearchScope(
  realRoot: string,
  fs: WorkspaceFs,
  relativePaths: readonly string[] = [],
): SearchScope {
  return {
    workspace: detectWorkspaceAt(realRoot, fs),
    scopeId: WORKSPACE_SEARCH_SCOPE_ID,
    relativePaths,
  };
}

function assertAllowedGlobScopes(
  request: WorkspaceSearchRequest | WorkspaceReplacePreviewRequest,
): void {
  for (const pattern of [...request.includeGlobs, ...request.excludeGlobs]) {
    if (pathIsDenied(pattern)) {
      throw new FilesError(403, "DENIED", DENIED_MESSAGE);
    }
  }
  if (
    "scopePath" in request &&
    request.scopePath !== undefined &&
    pathIsDenied(request.scopePath)
  ) {
    throw new FilesError(403, "DENIED", DENIED_MESSAGE);
  }
}

function assertAllowedApplyFiles(request: WorkspaceReplaceApplyRequest): void {
  for (const file of request.files) {
    if (pathIsDenied(file.path)) {
      throw new PathDeniedError(file.path, DENIED_MESSAGE);
    }
  }
}

function assertAllowedSymbolScope(request: WorkspaceSymbolSearchRequest): void {
  if (request.scopePath !== undefined && pathIsDenied(request.scopePath)) {
    throw new FilesError(403, "DENIED", DENIED_MESSAGE);
  }
}

type SearchTermsRequest =
  WorkspaceSearchRequest | WorkspaceReplacePreviewRequest | WorkspaceReplaceApplyRequest;

function escapeLiteralForRegex(value: string): string {
  let escaped = "";
  for (const ch of value) {
    escaped += ".+*?^${}()|[]\\".includes(ch) ? `\\${ch}` : ch;
  }
  return escaped;
}

// "literal" mode maps onto the "regex" RetrievalQuery kind with the query character-escaped,
// rather than onto the whitespace-free "exact-symbol" kind: `buildExactSymbolMatcher`
// (repoSearchMatchers.ts) rejects any query containing whitespace, which would make literal
// mode unusable for the common case of searching a multi-word string. A literal query with
// embedded spaces (e.g. "parse Config") therefore matches the exact multi-word substring
// unchanged, not just its first token.
function patternForRequest(request: SearchTermsRequest): string {
  const pattern = request.mode === "literal" ? escapeLiteralForRegex(request.query) : request.query;
  return request.wholeWord === true ? String.raw`\b(?:${pattern})\b` : pattern;
}

function queryForRequest(
  request: WorkspaceSearchRequest | WorkspaceReplacePreviewRequest,
  maxResults: number,
): RetrievalQuery {
  return {
    kind: "regex",
    text: patternForRequest(request),
    caseSensitive: request.caseSensitive,
    maxResults,
    emittedAtMs: Date.now(),
  };
}

function candidatePathGlobs(request: WorkspaceSearchRequest | WorkspaceReplacePreviewRequest): {
  readonly include: readonly string[];
  readonly exclude: readonly string[];
} {
  return {
    include: request.includeGlobs,
    exclude: request.excludeGlobs,
  };
}

function searchRouteErrorResult(error: unknown): RouteResult | undefined {
  if (
    error instanceof RepoSearchInvalidQueryError ||
    error instanceof RepoSearchInvalidRangeError
  ) {
    return invalidRequest(error.message);
  }
  if (error instanceof RepoSearchUnsupportedFileError) {
    return { status: 400, body: errorBody("UNSUPPORTED_FILE", error.message) };
  }
  if (error instanceof PathDeniedError) {
    return { status: 403, body: errorBody("DENIED", error.message) };
  }
  if (error instanceof FileTooLargeError) {
    return { status: 400, body: errorBody("UNSUPPORTED_FILE", error.message) };
  }
  return undefined;
}

function buildMatchRegex(request: SearchTermsRequest): RegExp {
  return compileSafeWorkspaceSearchRegex(patternForRequest(request), request.caseSensitive);
}

async function snippetForMatch(
  scope: SearchScope,
  fs: WorkspaceFs,
  path: string,
  startLine: number,
  endLine: number,
  signal: AbortSignal,
): Promise<string> {
  const result = await readExcerpt(
    scope,
    {
      scopePath: path,
      startLine: Math.max(1, startLine - 1),
      endLine: endLine + 1,
      maxBytes: WORKSPACE_SEARCH_SNIPPET_BYTES,
    },
    { signal, fs, ...EDITOR_SEARCH_LANE },
  );
  return result.content;
}

async function buildSearchResponse(
  scope: SearchScope,
  fs: WorkspaceFs,
  request: WorkspaceSearchRequest,
  signal: AbortSignal,
): Promise<WorkspaceSearchResponse> {
  const query = queryForRequest(request, request.maxResults);
  const result = await searchText(scope, query, DEFAULT_SEARCH_LIMITS, {
    signal,
    fs,
    candidatePathGlobs: candidatePathGlobs(request),
    ...EDITOR_SEARCH_LANE,
  });
  const matches = [];
  for (const atom of result.atoms) {
    if (matches.length >= request.maxResults) break;
    if (atom.lineRange === undefined) continue;
    const { startLine, endLine } = atom.lineRange;
    // One snippet read at a time, at most maxResults of them, keeps open files bounded.
    const snippet = await snippetForMatch(scope, fs, atom.scopePath, startLine, endLine, signal); // NOSONAR typescript:S9382
    matches.push({ path: atom.scopePath, lineRange: atom.lineRange, snippet, score: atom.score });
  }
  return {
    results: matches,
    truncated: result.truncated || result.atoms.length > request.maxResults,
    filesScanned: result.filesScanned,
    elapsedMs: result.elapsedMs,
  };
}

function expandCaptureGroupReferences(
  replacement: string,
  match: RegExpExecArray,
  remaining: number,
): string | null {
  const parts: string[] = [];
  let end = 0;
  for (const reference of replacement.matchAll(/\$([1-9]\d*)/gu)) {
    const literal = replacement.slice(end, reference.index);
    const text = match[Number.parseInt(reference[1] ?? "", 10)] ?? reference[0];
    // UTF-8 needs at least one byte per UTF-16 code unit. Bound the join, then measure its bytes.
    remaining -= literal.length + text.length;
    if (remaining < 0) return null;
    parts.push(literal, text);
    end = reference.index + reference[0].length;
  }
  const tail = replacement.slice(end);
  if (tail.length > remaining) return null;
  parts.push(tail);
  return parts.join("");
}

/** How one replace request rewrites text. Preview and apply build it from the same request terms. */
interface ReplaceRule {
  readonly regex: RegExp;
  readonly replacement: string;
  readonly expandCaptures: boolean;
}

function replaceRuleFor(
  request: WorkspaceReplacePreviewRequest | WorkspaceReplaceApplyRequest,
): ReplaceRule {
  return {
    regex: buildMatchRegex(request),
    replacement: request.replacement,
    expandCaptures: request.mode === "regex",
  };
}

interface PlannedEdit {
  readonly offset: number;
  readonly edit: WorkspaceReplacePreviewEdit;
}

function editForMatch(
  lineIndex: number,
  match: RegExpExecArray,
  rule: ReplaceRule,
  remaining: number,
): WorkspaceReplacePreviewEdit | null {
  const text = match[0];
  const newText = rule.expandCaptures
    ? expandCaptureGroupReferences(rule.replacement, match, remaining)
    : rule.replacement;
  if (newText === null) return null;
  // Matching is per line, so a match starts and ends on the line it was found in.
  return {
    range: {
      startLine: lineIndex + 1,
      startColumn: match.index + 1,
      endLine: lineIndex + 1,
      endColumn: match.index + text.length + 1,
    },
    originalText: text,
    newText,
  };
}

// Scans every line of `content`, not just the lines `searchText`'s RAG-oriented "best
// representative lines" heuristic (`collectBestLines`/`insertBestLine`, capped at
// MAX_MATCHES_PER_FILE and prone to computing an enclosing range that excludes the very line that
// matched) happened to keep. That heuristic exists to pick diverse, bounded context for LLM
// evidence — it is not fit to decide which lines a human-confirmed replace is allowed to touch,
// and using it here silently dropped edits. `content` is already bounded by the caller's
// `maxBytesPerFileScanned` read, so an exhaustive re-scan stays within the same governed limits.
function* replaceMatches(
  content: string,
  regex: RegExp,
): Generator<{
  readonly offset: number;
  readonly lineIndex: number;
  readonly match: RegExpExecArray;
}> {
  const lineStarts = computeLineStarts(content);
  for (const [lineIndex, lineStart] of lineStarts.entries()) {
    // Match in the same logical line that the browser uses to apply a reviewed range.
    const line = content.slice(lineStart, lineContentEnd(content, lineStarts, lineIndex));
    // matchAll advances empty Unicode matches by a code point and keeps UTF-16 edit columns.
    for (const match of line.matchAll(regex)) {
      yield { offset: lineStart + match.index, lineIndex, match };
    }
  }
}

/**
 * The one place that decides what a replace does to a file, for the preview a person reviews and
 * for the apply that follows. The edits follow from the text and the rule alone, so apply gets the
 * reviewed edits back from content the base hash proves unchanged. Return null if either the
 * original exceeds the patch source limit or the result exceeds the replacement limit.
 */
function planReplace(
  content: string,
  rule: ReplaceRule,
  preview?: PreviewBudget,
): readonly PlannedEdit[] | null {
  const planned: PlannedEdit[] = [];
  let insertedBytes = 0;
  let resultBytes = Buffer.byteLength(content, "utf8");
  if (resultBytes > PATCH_SOURCE_MAX_FILE_BYTES) return null;
  for (const { offset, lineIndex, match } of replaceMatches(content, rule.regex)) {
    const remaining = WORKSPACE_REPLACE_MAX_RESULT_BYTES - insertedBytes;
    const edit = editForMatch(lineIndex, match, rule, remaining);
    if (edit === null) return null;
    const newBytes = Buffer.byteLength(edit.newText, "utf8");
    insertedBytes += newBytes;
    resultBytes += newBytes - Buffer.byteLength(edit.originalText, "utf8");
    // The inserted text alone is already part of the result: stop before more of it is collected.
    if (insertedBytes > WORKSPACE_REPLACE_MAX_RESULT_BYTES) return null;
    if (preview !== undefined && !reservePreviewBytes(preview, edit)) return null;
    planned.push({ offset, edit });
  }
  return resultBytes > WORKSPACE_REPLACE_MAX_RESULT_BYTES ? null : planned;
}

function replacedText(content: string, planned: readonly PlannedEdit[]): string {
  const parts: string[] = [];
  let end = 0;
  for (const { offset, edit } of planned) {
    parts.push(content.slice(end, offset), edit.newText);
    end = offset + edit.originalText.length;
  }
  parts.push(content.slice(end));
  return parts.join("");
}

interface PreviewBudget {
  remaining: number;
}

// Charge the exact encoded entry and a comma before retaining it. Measuring each edit here
// avoids allocating a huge array just to decide whether it can be serialized.
function reservePreviewBytes(budget: PreviewBudget, entry: object): boolean {
  budget.remaining -= Buffer.byteLength(JSON.stringify(entry)) + 1;
  return budget.remaining >= 0;
}

function buildReplaceFileEdit(
  scope: SearchScope,
  fs: WorkspaceFs,
  path: string,
  rule: ReplaceRule,
  budget: PreviewBudget,
): WorkspaceReplacePreviewFileEdit | "oversized" | undefined {
  const content = readWorkspaceFileForEditing(scope.workspace, path, EDITOR_READ_OPTIONS, fs);
  const planned = planReplace(content.rawText, rule, budget);
  if (planned === null) return "oversized";
  if (planned.length === 0) return undefined;
  const edits = planned.map(({ edit }) => edit);
  // The renderer and live buffer use the same exact base for zero-width edits that the
  // closed-file apply checks before recomputing the edits.
  const baseContentHash = contentHash(content.rawText);
  reservePreviewBytes(budget, { path, baseContentHash, edits: [] });
  return { path, baseContentHash, edits };
}

// Returns the distinct file paths `searchText` found at least one match in, in ranked order.
// This is used only to decide WHICH FILES to open for replace; `buildReplaceFileEdit` then
// exhaustively re-scans each file's full (already bounded) content for every match rather than
// trusting the search engine's per-line sampling.
function collectMatchedPaths(
  atoms: Awaited<ReturnType<typeof searchText>>["atoms"],
): readonly string[] {
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const atom of atoms) {
    if (atom.lineRange === undefined) continue;
    if (seen.has(atom.scopePath)) continue;
    seen.add(atom.scopePath);
    paths.push(atom.scopePath);
  }
  return paths;
}

interface ReplacePreviewFiles {
  readonly files: readonly WorkspaceReplacePreviewFileEdit[];
  readonly oversizedFileCount: number;
}

function buildReplacePreviewFiles(
  scope: SearchScope,
  fs: WorkspaceFs,
  request: WorkspaceReplacePreviewRequest,
  paths: readonly string[],
): ReplacePreviewFiles {
  const rule = replaceRuleFor(request);
  const files: WorkspaceReplacePreviewFileEdit[] = [];
  let oversizedFileCount = 0;
  // The envelope holds just counts, a boolean and the closed search coverage reasons.
  let remaining = MAX_REPLACE_PREVIEW_BYTES - 1024;
  for (const path of paths) {
    if (files.length >= request.maxFiles) break;
    const budget = { remaining };
    const file = buildReplaceFileEdit(scope, fs, path, rule, budget);
    if (budget.remaining < 0) break;
    if (file === "oversized") oversizedFileCount += 1;
    else if (file !== undefined) {
      files.push(file);
      remaining = budget.remaining;
    }
  }
  return { files, oversizedFileCount };
}

interface ReplacePreview {
  readonly response: WorkspaceReplacePreviewResponse;
  readonly oversizedFileCount: number;
}

async function buildReplacePreviewResponse(
  scope: SearchScope,
  fs: WorkspaceFs,
  request: WorkspaceReplacePreviewRequest,
  signal: AbortSignal,
): Promise<ReplacePreview> {
  const query = queryForRequest(request, DEFAULT_SEARCH_LIMITS.maxMatchesReturned);
  const result = await searchText(scope, query, DEFAULT_SEARCH_LIMITS, {
    signal,
    fs,
    candidatePathGlobs: candidatePathGlobs(request),
    ...EDITOR_SEARCH_LANE,
  });
  const paths = collectMatchedPaths(result.atoms);
  const { files, oversizedFileCount } = buildReplacePreviewFiles(scope, fs, request, paths);
  const editCount = files.reduce((total, file) => total + file.edits.length, 0);
  const omittedFileCount = Math.max(0, paths.length - files.length);
  const response: WorkspaceReplacePreviewResponse = {
    files,
    fileCount: files.length,
    editCount,
    // KEIKO-0645/KEIKO-0645-r3: `truncated` is the union of both truncation causes; `omittedFileCount`
    // and `searchTruncationReasons` let a caller reason about each cause independently.
    // `searchTruncationReasons` is `result.coverage.reasons` verbatim -- it may report "match-cap",
    // "timeout", "depth-pruned", or "aborted" without any distinct matching file having been
    // omitted from the upstream search; only "file-cap" means a matching file was actually dropped.
    truncated: result.truncated || omittedFileCount > 0,
    omittedFileCount,
    searchTruncationReasons: result.coverage.reasons,
  };
  return { response, oversizedFileCount };
}

function parseWorkspaceSearchRequest(body: Record<string, unknown>): WorkspaceSearchRequest {
  return {
    root: rootFieldOf(body) ?? "",
    ...(body.scopePath === undefined ? {} : { scopePath: body.scopePath as string }),
    query: body.query as string,
    mode: body.mode as WorkspaceSearchRequest["mode"],
    caseSensitive: body.caseSensitive as boolean,
    ...(body.wholeWord === undefined ? {} : { wholeWord: body.wholeWord as boolean }),
    includeGlobs: body.includeGlobs as readonly string[],
    excludeGlobs: body.excludeGlobs as readonly string[],
    maxResults: body.maxResults as number,
  };
}

function parseWorkspaceSymbolSearchRequest(
  body: Record<string, unknown>,
): WorkspaceSymbolSearchRequest {
  return {
    root: rootFieldOf(body) ?? "",
    query: body.query as string,
    maxResults: body.maxResults as number,
    ...(typeof body.scopePath === "string" ? { scopePath: body.scopePath } : {}),
  };
}

function symbolScore(record: SymbolGraphRecord, normalizedQuery: string): number {
  const symbol = record.symbol.toLowerCase();
  if (symbol === normalizedQuery) return 1;
  if (symbol.startsWith(normalizedQuery)) return Math.max(0.85, record.confidence);
  return Math.min(0.75, record.confidence);
}

function symbolResult(
  record: SymbolGraphRecord,
  normalizedQuery: string,
): WorkspaceSymbolSearchResult | null {
  if (record.kind !== "definition" || record.definitionKind === undefined) return null;
  if (!record.symbol.toLowerCase().includes(normalizedQuery)) return null;
  return {
    symbol: record.symbol,
    kind: record.definitionKind,
    path: record.scopePath,
    line: record.line,
    score: symbolScore(record, normalizedQuery),
    ...(record.enclosingSymbol === undefined ? {} : { enclosingSymbol: record.enclosingSymbol }),
  };
}

async function buildSymbolSearchResponse(
  scope: SearchScope,
  fs: WorkspaceFs,
  request: WorkspaceSymbolSearchRequest,
  signal: AbortSignal,
): Promise<WorkspaceSymbolSearchResponse> {
  const startedAt = Date.now();
  const graph = await buildSymbolGraph(scope, DEFAULT_SEARCH_LIMITS, fs, signal);
  const normalizedQuery = request.query.trim().toLowerCase();
  const allResults = graph.records
    .map((record) => symbolResult(record, normalizedQuery))
    .filter((result): result is WorkspaceSymbolSearchResult => result !== null)
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.line - b.line);
  return {
    results: allResults.slice(0, request.maxResults),
    truncated: graph.diagnostics.truncated || allResults.length > request.maxResults,
    filesScanned: graph.diagnostics.filesScanned,
    elapsedMs: Math.max(0, Date.now() - startedAt),
  };
}

function parseWorkspaceReplacePreviewRequest(
  body: Record<string, unknown>,
): WorkspaceReplacePreviewRequest {
  return {
    root: rootFieldOf(body) ?? "",
    query: body.query as string,
    mode: body.mode as WorkspaceReplacePreviewRequest["mode"],
    caseSensitive: body.caseSensitive as boolean,
    wholeWord: body.wholeWord as boolean | undefined,
    includeGlobs: body.includeGlobs as readonly string[],
    excludeGlobs: body.excludeGlobs as readonly string[],
    replacement: body.replacement as string,
    maxFiles: body.maxFiles as number,
  };
}

function parseWorkspaceReplaceApplyRequest(
  body: Record<string, unknown>,
): WorkspaceReplaceApplyRequest {
  return {
    root: rootFieldOf(body) ?? "",
    query: body.query as string,
    mode: body.mode as WorkspaceReplaceApplyRequest["mode"],
    caseSensitive: body.caseSensitive as boolean,
    wholeWord: body.wholeWord as boolean | undefined,
    replacement: body.replacement as string,
    files: body.files as readonly WorkspaceReplaceApplyFile[],
  };
}

function contentHash(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function conflictFor(
  file: WorkspaceReplaceApplyFile,
  detail: string,
): WorkspaceReplaceApplyConflict {
  return { path: file.path, reason: "write-conflict", detail };
}

function diffLines(content: string): readonly string[] {
  if (content.length === 0) return [];
  const lines = content.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function renderFullFileModifyDiff(path: string, original: string, next: string): string {
  const oldLines = diffLines(original);
  const newLines = diffLines(next);
  return [
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${String(oldLines.length)} +1,${String(newLines.length)} @@`,
    ...oldLines.map((line) => `-${line}`),
    ...newLines.map((line) => `+${line}`),
    "",
  ].join("\n");
}

function validationReason(
  validation: ReturnType<typeof validatePatch>,
): WorkspaceReplaceApplyConflict["reason"] {
  if (validation.conflicts.length > 0) return "write-conflict";
  if (validation.files.length === 0 && validation.reasons.length === 0) return "empty-patch";
  const code = validation.reasons[0]?.code;
  if (code === "path-denied" || code === "path-unsafe") return "out-of-scope";
  return "invalid-patch";
}

function validationDetail(validation: ReturnType<typeof validatePatch>): string {
  const conflict = validation.conflicts[0];
  if (conflict !== undefined) return conflict.reason;
  return validation.reasons[0]?.message ?? "replace patch validation failed";
}

function validateReplacePatchPreflight(
  scope: SearchScope,
  fs: WorkspaceFs,
  file: WorkspaceReplaceApplyFile,
  original: string,
  next: string,
  signal: AbortSignal,
): WorkspaceReplaceApplyConflict | null {
  // Preflight through keiko-tools for scope/conflict semantics, then write the exact range-applied
  // text below so no-final-newline files are not normalized by the hunk applier. The limits
  // override is required — see REPLACE_APPLY_PREFLIGHT_LIMITS.
  const diff = renderFullFileModifyDiff(file.path, original, next);
  // Only this renderer supplies the diff markers. A literal backslash-n in the reviewed text
  // belongs to the file, including when a plus, minus or space follows it.
  const preflight = {
    fs,
    limits: REPLACE_APPLY_PREFLIGHT_LIMITS,
    lineBreakMarkers: "verbatim",
  } as const;
  const validation = validatePatch(scope.workspace, diff, preflight);
  if (!validation.ok) {
    return {
      path: file.path,
      reason: validationReason(validation),
      detail: validationDetail(validation),
    };
  }
  try {
    applyPatch(scope.workspace, diff, {
      ...preflight,
      applyEnabled: true,
      signal,
      writer: PREFLIGHT_WRITER,
    });
    return null;
  } catch (error) {
    return conflictFor(
      file,
      error instanceof Error ? error.message : "replace patch preflight failed",
    );
  }
}

// The read, the edit re-application and the keiko-tools preflight above all run on the capability
// proved once at admission; the write below is the only step that leaves authorized memory, and the
// preflight is a real window in which authority can be revoked or the root identity replaced. So the
// writer is constructed from a capability re-proved immediately before it, and the path it is handed
// comes from THAT proof rather than the admission-time scope — never a bare contained Node writer
// over a root string that a mid-request revocation has already invalidated (#3347).
function writeReplacedFile(
  resolveAccess: () => WorkspaceRootAccess | undefined,
  file: WorkspaceReplaceApplyFile,
  next: string,
): void {
  const access = resolveAccess();
  if (access === undefined) throw new FilesError(403, "DENIED", DENIED_MESSAGE);
  const writer = createContainedNodeWorkspaceWriter(access.canonicalRoot);
  writer.writeFileUtf8(join(access.canonicalRoot, file.path), next);
}

function applyReplaceFile(
  scope: SearchScope,
  fs: WorkspaceFs,
  file: WorkspaceReplaceApplyFile,
  rule: ReplaceRule,
  signal: AbortSignal,
  resolveAccess: () => WorkspaceRootAccess | undefined,
): WorkspaceReplaceApplyConflict | null {
  const content = readWorkspaceFileForEditing(scope.workspace, file.path, EDITOR_READ_OPTIONS, fs);
  if (contentHash(content.rawText) !== file.baseContentHash) {
    return conflictFor(file, "file changed since preview");
  }
  const planned = planReplace(content.rawText, rule);
  if (planned === null) {
    return { path: file.path, reason: "invalid-patch", detail: "replaced file would be too large" };
  }
  if (planned.length === 0) return conflictFor(file, "replace no longer matches current content");
  const next = replacedText(content.rawText, planned);
  const patchConflict = validateReplacePatchPreflight(
    scope,
    fs,
    file,
    content.rawText,
    next,
    signal,
  );
  if (patchConflict !== null) return patchConflict;
  writeReplacedFile(resolveAccess, file, next);
  return null;
}

function buildReplaceApplyResponse(
  scope: SearchScope,
  fs: WorkspaceFs,
  request: WorkspaceReplaceApplyRequest,
  signal: AbortSignal,
  resolveAccess: () => WorkspaceRootAccess | undefined,
): WorkspaceReplaceApplyResponse {
  const rule = replaceRuleFor(request);
  let appliedCount = 0;
  const conflicts: WorkspaceReplaceApplyConflict[] = [];
  for (const file of request.files) {
    try {
      const conflict = applyReplaceFile(scope, fs, file, rule, signal, resolveAccess);
      if (conflict === null) appliedCount += 1;
      else conflicts.push(conflict);
    } catch (error) {
      // A revoked root is NOT one file's write conflict: it is the whole request losing the
      // authority it was admitted under, so it must reach runFilesHandler as a 403 instead of being
      // downgraded into a per-file `out-of-scope` entry under a 200.
      if (error instanceof FilesError) throw error;
      conflicts.push({
        path: file.path,
        reason: "out-of-scope",
        detail: error instanceof Error ? error.message : "replace apply failed",
      });
    }
  }
  return { appliedCount, conflictCount: conflicts.length, conflicts };
}

type RequestRoot = Awaited<ReturnType<typeof resolveRequestRoot>>;

/** How one route here reads its request: a bounded body, parsed, then validated by the contract. */
interface SearchRouteRequest<Request extends { readonly root: string }> {
  readonly maxBytes: number;
  readonly parse: (body: Record<string, unknown>) => Request;
  readonly validate: (
    request: Request,
  ) => { readonly ok: true } | { readonly ok: false; readonly reasons: readonly string[] };
}

/** The frame every route here shares: read the request, resolve its root, answer a known failure. */
async function runSearchRoute<Request extends { readonly root: string }>(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  { maxBytes, parse, validate }: SearchRouteRequest<Request>,
  respond: (request: Request, root: RequestRoot) => Promise<RouteResult>,
): Promise<RouteResult> {
  const body = await readJsonObject(ctx.req, maxBytes);
  if (isRouteResult(body)) return body;
  const request = parse(body);
  const validation = validate(request);
  if (!validation.ok) return invalidRequest(validation.reasons.join("; "));
  return runFilesHandler(async () => {
    const root = await resolveRequestRoot(ctx, deps, request.root);
    try {
      return await respond(request, root);
    } catch (error) {
      const routeError = searchRouteErrorResult(error);
      if (routeError !== undefined) return routeError;
      throw error;
    }
  });
}

function requestedSearchScope(
  { canonicalRoot, fs }: RequestRoot["access"],
  request: { readonly scopePath?: string | undefined },
): SearchScope {
  const { scopePath } = request;
  return buildSearchScope(canonicalRoot, fs, scopePath === undefined ? [] : [scopePath]);
}

export function handleEditorWorkspaceSearch(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const route = {
    maxBytes: MAX_WORKSPACE_SEARCH_BODY_BYTES,
    parse: parseWorkspaceSearchRequest,
    validate: validateWorkspaceSearchRequest,
  };
  return runSearchRoute(ctx, deps, route, async (request, { access }) => {
    assertAllowedGlobScopes(request);
    const scope = requestedSearchScope(access, request);
    const response = await buildSearchResponse(scope, access.fs, request, clientAbortSignal(ctx));
    return { status: 200, body: deps.redactor(response) };
  });
}

export function handleEditorWorkspaceSymbols(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const route = {
    maxBytes: MAX_WORKSPACE_SEARCH_BODY_BYTES,
    parse: parseWorkspaceSymbolSearchRequest,
    validate: validateWorkspaceSymbolSearchRequest,
  };
  return runSearchRoute(ctx, deps, route, async (request, { access }) => {
    assertAllowedSymbolScope(request);
    const scope = requestedSearchScope(access, request);
    const signal = clientAbortSignal(ctx);
    const response = await buildSymbolSearchResponse(scope, access.fs, request, signal);
    return { status: 200, body: deps.redactor(response) };
  });
}

// The replace PREVIEW response is the one payload on this route that is deliberately NOT
// re-serialized through the live-payload redactor, and this is the reasoning, boundary by boundary.
//
//   * WHAT IT CARRIES. Every string leaf of `WorkspaceReplacePreviewResponse` is control data the
//     browser must use unchanged: `originalText` is a byte-exact slice of the file that an open
//     Editor buffer compares against its own text, `newText` is the replacement this same browser
//     just typed and is what that buffer WRITES, `baseContentHash` is a sha256 the apply route
//     matches, `path` is workspace-relative. `deepRedactStrings` rewrites each leaf independently,
//     so a leaf that is ITSELF secret-shaped came back masked — and redacting a value the caller
//     must use does not hide it, it corrupts the exchange. A masked `originalText` made a
//     secret-shaped string unreplaceable; a masked `newText` wrote "[REDACTED]" into the source.
//
//   * WHO READS IT. Browser only. `/api/editor/workspace-search/replace-preview` and
//     `.../replace-apply` are registered for the UI alone; the editor agent bridge
//     (`agentRoutes.ts` -> `runSearchWorkspaceAction`) reaches `handleEditorWorkspaceSearch` and
//     `handleEditorWorkspaceSymbols` and nothing here. No model prompt, transcript, manifest,
//     evidence atom, audit record or operator diagnostic is built from this response — `writeJson`
//     serializes it to the socket and the only diagnostic sink on the path fires on a throw, with
//     the redactor already applied to the message.
//
//   * WHAT IT EXPOSES THAT IS NOT ALREADY EXPOSED. Nothing. `GET /api/files/content`
//     (`readFilesContent` -> `editableTextContent`) already returns the same files' bytes to the
//     same browser unredacted — it has to, or the editor would save the mask over the source. The
//     preview returns strictly smaller slices of exactly those bytes, for exactly those files.
//
//   * WHY VERBATIM IS THE GOVERNED FORM. The preview IS the artifact the human approves before a
//     write. A masked diff asks for approval of text that is not in the file and will not be
//     written, which is the same class of failure the raw-read lane
//     (`keiko-workspace/src/editorRead.ts`) was opened for, one hop further out.
//
// Everything else on this route keeps the redactor. The SEARCH response is agent-reachable and its
// snippets can reach a model prompt, so it stays redacted; the APPLY response carries counts plus
// conflict `detail` strings, which are diagnostics, so it stays redacted too.
export function handleEditorWorkspaceReplacePreview(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const route = {
    maxBytes: WORKSPACE_REPLACE_PREVIEW_MAX_BODY_BYTES,
    parse: parseWorkspaceReplacePreviewRequest,
    validate: validateWorkspaceReplacePreviewRequest,
  };
  return runSearchRoute(ctx, deps, route, async (request, { access }) => {
    const { canonicalRoot, fs } = access;
    assertAllowedGlobScopes(request);
    const scope = buildSearchScope(canonicalRoot, fs);
    const signal = clientAbortSignal(ctx);
    const preview = await buildReplacePreviewResponse(scope, fs, request, signal);
    recordWorkspaceReplacePreviewed(deps, ctx.correlationId, preview);
    return { status: 200, body: preview.response };
  });
}

export function handleEditorWorkspaceReplaceApply(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const route = {
    maxBytes: WORKSPACE_REPLACE_APPLY_MAX_BODY_BYTES,
    parse: parseWorkspaceReplaceApplyRequest,
    validate: validateWorkspaceReplaceApplyRequest,
  };
  return runSearchRoute(ctx, deps, route, async (request, root) => {
    const { canonicalRoot, fs } = root.access;
    const resolveAccess = requestRootAccessResolver(ctx, deps, root);
    assertAllowedApplyFiles(request);
    const scope = buildSearchScope(canonicalRoot, fs);
    // A replace a person applies waits for a runtime revert write in flight and lands after it.
    const response = await runHumanWriteOrBusy(
      canonicalRoot,
      () =>
        Promise.resolve(
          buildReplaceApplyResponse(scope, fs, request, clientAbortSignal(ctx), resolveAccess),
        ),
      ctx.correlationId,
    );
    recordWorkspaceReplaceApplied(deps, ctx.correlationId, response);
    return { status: 200, body: deps.redactor(response) };
  });
}
