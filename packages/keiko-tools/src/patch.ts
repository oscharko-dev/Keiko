// Patch workflow: validate (all checks, structured report), renderDryRun (preview, never
// writes), and applyPatch (fail-closed, atomic with multi-file rollback). Every target path is
// validated via resolveWithinWorkspace + isDenied; the validated absolute path is the ONLY value
// handed to the WorkspaceWriter, so a static analyser's path sanitizer sits on this boundary
// (ADR-0006 D4). node:fs is never imported here — reads go through WorkspaceFs, writes through
// WorkspaceWriter, both injected.

import { dirname } from "node:path";
import {
  containedRealPathInfo,
  isDenied,
  PathDeniedError,
  PathEscapeError,
  resolveWithinWorkspace,
  type WorkspaceFs,
  type WorkspaceInfo,
  type WorkspaceStat,
} from "@oscharko-dev/keiko-workspace";
import {
  isWorkspacePathSnapshotCurrent,
  nodeWorkspaceFs,
} from "@oscharko-dev/keiko-workspace/internal/fs";
import { isAllowedContainedPathParent } from "@oscharko-dev/keiko-workspace/internal/realpath-policy";
import type { EditorDocumentVersion } from "@oscharko-dev/keiko-contracts";
import { TOOL_CATALOG_LIMITS } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { sha256Hex } from "@oscharko-dev/keiko-security";
import {
  CommandCancelledError,
  PatchApplyDisabledError,
  PatchApplyError,
  PatchValidationError,
} from "./errors.js";
import {
  discardCommittedWrites,
  reportPendingAliases,
  storeFailureReporter,
  type PatchCleanupStore,
  type PatchCleanupReporter,
} from "./patch-cleanup.js";
import { computeFileContent, type ApplyOutcome } from "./patch-content.js";
import { normalizeUnifiedDiffHunks } from "./patch-normalize.js";
import { parseUnifiedDiff, PatchParseError } from "./patch-parse.js";
import {
  decodedSourceText,
  sourceTextView,
  type PatchByteOrderMark,
  type PatchSourceTextView,
} from "./patch-text-view.js";
import {
  createContainedNodeWorkspaceWriter,
  forgetAbsentReservations,
  IncompleteWriteError,
  type RetainedChange,
  type WorkspaceWriter,
} from "./writer.js";
import {
  DEFAULT_PATCH_LIMITS,
  type PatchApplyResult,
  type PatchChangeKind,
  type PatchConflict,
  type PatchFileChange,
  type PatchHunk,
  type PatchLimits,
  type PatchRejection,
  type PatchValidation,
} from "./types.js";

export const PATCH_SOURCE_MAX_FILE_BYTES = 1_000_000;
const PATCH_SOURCE_MAX_TOTAL_BYTES = 4_000_000;

interface SourceReadBudget {
  totalBytes: number;
}

interface SourceSnapshot {
  readonly absolute: string;
  readonly stat?: WorkspaceStat | undefined;
  /** The file's raw decoded text, byte order mark included: what a rollback writes back. */
  readonly content: string | undefined;
  /** The digest of the text without the mark, the identity every governed reader reports. */
  readonly sourceContentHash: string;
  readonly sourceVersion?: EditorDocumentVersion | undefined;
}

class SourceReadError extends Error {
  readonly rejection: PatchRejection;

  constructor(rejection: PatchRejection) {
    super(rejection.message);
    this.name = "SourceReadError";
    this.rejection = rejection;
  }
}

function containsNul(value: string): boolean {
  return value.includes("\u0000");
}

function isBinaryDiff(diff: string): boolean {
  return (
    diff.includes("GIT binary patch") || /^Binary files .* differ$/m.test(diff) || containsNul(diff)
  );
}

/**
 * How a diff's body lines are read for the literal text `\n+`, `\n-` and `\n ` (a backslash and an
 * "n" before a diff marker).
 *
 * - `"reject"` (the default, and the reading of any other value) refuses such a diff as `malformed`:
 *   it is the guard against a model that collapses a diff's lines into one and separates them with
 *   escaped line breaks.
 * - `"verbatim"` reads that text as two ordinary characters of a body line. Only a caller that
 *   rendered the diff itself, from the bytes of a governed read of the real file, may pass it, and
 *   never for model-authored diff text: there the guard is the only defence against the incident
 *   it exists for (#3876 review). It lifts that one heuristic; every other check is unchanged.
 */
export type PatchLineBreakMarkers = "reject" | "verbatim";

// The checks one inspection applies, resolved once from the caller's deps.
interface InspectionPolicy {
  readonly limits: PatchLimits;
  readonly allowOverwrite: boolean;
  readonly lineBreakMarkers: PatchLineBreakMarkers;
}

function hasEscapedDiffLineBreak(diff: string): boolean {
  return (
    diff.includes(String.raw`\n+`) ||
    diff.includes(String.raw`\n-`) ||
    diff.includes(String.raw`\n `)
  );
}

function enforcePath(workspace: WorkspaceInfo, fs: WorkspaceFs, path: string): string {
  let resolved: string;
  try {
    resolved = resolveWithinWorkspace(workspace.root, path);
  } catch (error) {
    if (error instanceof PathEscapeError) {
      throw error;
    }
    throw error;
  }
  const rel = resolved.slice(workspace.root.length).replace(/^[/\\]/, "");
  if (isDenied(rel === "" ? path : rel)) {
    throw new PathDeniedError("path matches an always-on deny pattern", path);
  }
  const info = containedRealPathInfo(fs, workspace.root, resolved);
  if (!realPathMatchesLexicalTarget(fs, workspace.root, resolved, rel, info)) {
    throw new PathDeniedError("path resolves through an in-workspace alias", path);
  }
  if (fs.exists(resolved) && (fs.stat(resolved).hardLinkCount ?? 1) > 1) {
    throw new PathDeniedError("path resolves through a hard-linked alias", path);
  }
  if (isDenied(info.realRelative)) {
    throw new PathDeniedError("path matches an always-on deny pattern", path);
  }
  return resolved;
}

// A missing target is judged by the workspace's own parent predicate, which compares host-separated
// paths: a Windows create below a new directory was refused as an alias by a "/"-only comparison.
function realPathMatchesLexicalTarget(
  fs: WorkspaceFs,
  root: string,
  absolutePath: string,
  rel: string,
  info: ReturnType<typeof containedRealPathInfo>,
): boolean {
  if (fs.exists(absolutePath)) {
    return info.realRelative === rel;
  }
  return isAllowedContainedPathParent(info, root, rel);
}

function safePath(
  workspace: WorkspaceInfo,
  fs: WorkspaceFs,
  path: string,
): PatchRejection | undefined {
  try {
    enforcePath(workspace, fs, path);
    return undefined;
  } catch (error) {
    if (error instanceof PathEscapeError) {
      return { code: "path-unsafe", message: "path escapes the workspace", path };
    }
    if (error instanceof PathDeniedError) {
      return { code: "path-denied", message: "path matches an always-on deny pattern", path };
    }
    return {
      code: "path-denied",
      message: "source file could not be inspected safely",
      path,
    };
  }
}

function collectPathReasons(
  workspace: WorkspaceInfo,
  fs: WorkspaceFs,
  files: readonly PatchFileChange[],
): PatchRejection[] {
  const reasons: PatchRejection[] = [];
  for (const file of files) {
    const rejection = safePath(workspace, fs, file.path);
    if (rejection !== undefined) {
      reasons.push(rejection);
    }
  }
  return reasons;
}

function sourceReadFailure(path: string, code: PatchRejection["code"], message: string): never {
  throw new SourceReadError({ code, message, path });
}

function normalizeSourceReadError(error: unknown, path: string): SourceReadError {
  if (error instanceof SourceReadError) {
    return error;
  }
  if (error instanceof PathEscapeError) {
    return new SourceReadError({
      code: "path-unsafe",
      message: "path escapes the workspace",
      path,
    });
  }
  if (error instanceof PathDeniedError) {
    return new SourceReadError({
      code: "path-denied",
      message: "path matches an always-on deny pattern",
      path,
    });
  }
  return new SourceReadError({
    code: "path-denied",
    message: "source file could not be inspected safely",
    path,
  });
}

function statSource(fs: WorkspaceFs, absolute: string, path: string): WorkspaceStat {
  try {
    return fs.stat(absolute);
  } catch {
    return sourceReadFailure(path, "path-denied", "source file could not be inspected safely");
  }
}

function reserveSourceBytes(stat: WorkspaceStat, budget: SourceReadBudget, path: string): void {
  if (!Number.isSafeInteger(stat.size) || stat.size < 0) {
    return sourceReadFailure(path, "path-denied", "source file could not be inspected safely");
  }
  if (stat.size > PATCH_SOURCE_MAX_FILE_BYTES) {
    return sourceReadFailure(path, "size-limit", "source file exceeds the per-file byte limit");
  }
  if (budget.totalBytes + stat.size > PATCH_SOURCE_MAX_TOTAL_BYTES) {
    return sourceReadFailure(path, "size-limit", "source files exceed the aggregate byte limit");
  }
  budget.totalBytes += stat.size;
}

function readSourceContent(fs: WorkspaceFs, absolute: string, path: string): string {
  try {
    return fs.readFileUtf8(absolute);
  } catch {
    return sourceReadFailure(path, "path-denied", "source file could not be read safely");
  }
}

function verifySourceBytes(
  content: string,
  stat: WorkspaceStat,
  budget: SourceReadBudget,
  path: string,
): void {
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > PATCH_SOURCE_MAX_FILE_BYTES) {
    return sourceReadFailure(path, "size-limit", "source file exceeds the per-file byte limit");
  }
  if (budget.totalBytes - stat.size + bytes > PATCH_SOURCE_MAX_TOTAL_BYTES) {
    return sourceReadFailure(path, "size-limit", "source files exceed the aggregate byte limit");
  }
  if (bytes !== stat.size) {
    return sourceReadFailure(path, "path-denied", "source file changed during validation");
  }
}

function inspectSource(
  workspace: WorkspaceInfo,
  fs: WorkspaceFs,
  path: string,
  budget: SourceReadBudget,
): SourceSnapshot {
  try {
    const absolute = enforcePath(workspace, fs, path);
    if (!fs.exists(absolute)) {
      return { absolute, content: undefined, sourceContentHash: sha256Hex("") };
    }
    const stat = statSource(fs, absolute, path);
    if (!stat.isFile || stat.isDirectory || stat.isSymbolicLink) {
      return sourceReadFailure(path, "path-denied", "source target is not a regular file");
    }
    if ((stat.hardLinkCount ?? 1) > 1) {
      return sourceReadFailure(path, "path-denied", "path matches an always-on deny pattern");
    }
    reserveSourceBytes(stat, budget, path);
    const content = readSourceContent(fs, absolute, path);
    verifySourceBytes(content, stat, budget, path);
    const sourceContentHash = sha256Hex(decodedSourceText(content));
    const sourceVersion = sourceVersionFromStat(stat, sourceContentHash);
    return {
      absolute,
      stat,
      content,
      sourceContentHash,
      ...(sourceVersion === undefined ? {} : { sourceVersion }),
    };
  } catch (error) {
    throw normalizeSourceReadError(error, path);
  }
}

function sourceVersionFromStat(
  stat: WorkspaceStat,
  contentHash: string,
): EditorDocumentVersion | undefined {
  const modifiedAt = stat.mtimeMs;
  if (modifiedAt === undefined || !Number.isFinite(modifiedAt) || modifiedAt < 0) return undefined;
  return { sizeBytes: stat.size, modifiedAt, contentHash };
}

// A second effect planned against the same original could recreate a deleted file with default
// permissions. Bind both the resolved name and the file identity so aliases cannot evade the check.
function registerSourceUse(
  uses: Map<string, PatchChangeKind>,
  file: PatchFileChange,
  source: SourceSnapshot,
): void {
  const path = process.platform === "win32" ? source.absolute.toLowerCase() : source.absolute;
  for (const key of [path, source.stat?.fileIdentity]) {
    if (key === undefined) continue;
    const previous = uses.get(key);
    if (previous !== undefined && (previous === "delete" || file.kind === "delete")) {
      return sourceReadFailure(file.path, "malformed", "a deleted file must have only one change");
    }
    uses.set(key, file.kind);
  }
}

function prepareSources(
  workspace: WorkspaceInfo,
  fs: WorkspaceFs,
  files: readonly PatchFileChange[],
  signal?: AbortSignal,
): ReadonlyMap<string, SourceSnapshot> {
  const budget: SourceReadBudget = { totalBytes: 0 };
  const sources = new Map<string, SourceSnapshot>();
  const uses = new Map<string, PatchChangeKind>();
  for (const file of files) {
    if (signal?.aborted === true) {
      throw new CommandCancelledError("apply cancelled before write planning completed");
    }
    const source = sources.get(file.path) ?? inspectSource(workspace, fs, file.path, budget);
    registerSourceUse(uses, file, source);
    sources.set(file.path, source);
  }
  return sources;
}

function toLines(content: string): string[] {
  if (content.length === 0) {
    return [];
  }
  const lines = content.split("\n");
  if (lines.at(-1) === "") {
    lines.pop();
  }
  return lines;
}

function hunkPreimageLines(file: PatchFileChange, hunkIndex: number): readonly string[] {
  const hunk = file.hunks[hunkIndex];
  if (hunk === undefined) {
    return [];
  }
  return hunk.lines
    .filter((line) => line.startsWith(" ") || line.startsWith("-"))
    .map((line) => line.slice(1));
}

function startsWithSequence(
  lines: readonly string[],
  index: number,
  needle: readonly string[],
): boolean {
  return needle.every((line, offset) => lines[index + offset] === line);
}

function uniqueSequenceIndex(
  lines: readonly string[],
  needle: readonly string[],
): number | undefined {
  if (needle.length === 0 || needle.length > lines.length) {
    return undefined;
  }
  let found: number | undefined;
  for (let index = 0; index <= lines.length - needle.length; index += 1) {
    if (!startsWithSequence(lines, index, needle)) {
      continue;
    }
    if (found !== undefined) {
      return undefined;
    }
    found = index;
  }
  return found;
}

function alignFileHunks(file: PatchFileChange, current: string | undefined): PatchFileChange {
  if (file.kind !== "modify") {
    return file;
  }
  if (current === undefined) {
    return isCreateOnlyModify(file) ? { ...file, kind: "create" } : file;
  }
  // A present but EMPTY file filled by a pure insertion (`@@ -0,0 +1,N @@`, what any diff tool
  // writes for an empty pre-image) has exactly one anchor, the file's start: line 1 (#3873 review).
  if (current === "" && isCreateOnlyModify(file)) {
    return { ...file, hunks: file.hunks.map((hunk) => ({ ...hunk, oldStart: 1, newStart: 1 })) };
  }
  const currentLines = toLines(current);
  const hunks = file.hunks.map((hunk, index) => {
    const preimage = hunkPreimageLines(file, index);
    if (hunk.oldStart > 0 && startsWithSequence(currentLines, hunk.oldStart - 1, preimage)) {
      return hunk;
    }
    const anchor = uniqueSequenceIndex(currentLines, preimage);
    if (anchor === undefined) {
      return hunk;
    }
    const start = anchor + 1;
    return { ...hunk, oldStart: start, newStart: start };
  });
  if (hunks.every((hunk, index) => hunk === file.hunks[index])) {
    return file;
  }
  return { ...file, hunks };
}

function isCreateOnlyModify(file: PatchFileChange): boolean {
  return (
    file.hunks.length > 0 &&
    file.hunks.every(
      (hunk) =>
        hunk.oldLines === 0 &&
        hunk.lines.every((line) => line.startsWith("+") || line.startsWith("\\")),
    )
  );
}

// The text one file change is matched against: a source with a byte order mark is read without it
// unless the diff spells it (patch-text-view.ts).
function sourceViewOf(
  file: PatchFileChange,
  sources: ReadonlyMap<string, SourceSnapshot>,
): PatchSourceTextView {
  return sourceTextView(file, sources.get(file.path)?.content);
}

function alignHunksToCurrentContent(
  files: readonly PatchFileChange[],
  sources: ReadonlyMap<string, SourceSnapshot>,
): readonly PatchFileChange[] {
  return files.map((file) => alignFileHunks(file, sourceViewOf(file, sources).text));
}

function unanchoredModifyReasons(files: readonly PatchFileChange[]): PatchRejection[] {
  return files
    .filter((file) => file.kind === "modify" && file.hunks.some((hunk) => hunk.oldStart <= 0))
    .map((file) => ({
      code: "malformed" as const,
      message: "modify hunk has no unique anchor",
      path: file.path,
    }));
}

function collectConflicts(
  files: readonly PatchFileChange[],
  sources: ReadonlyMap<string, SourceSnapshot>,
  allowOverwrite: boolean,
): PatchConflict[] {
  const conflicts: PatchConflict[] = [];
  for (const file of files) {
    const outcome = computeFileContent(file, sourceViewOf(file, sources).text, allowOverwrite);
    for (const conflict of outcome.conflicts) {
      conflicts.push({ path: file.path, hunkIndex: conflict.hunkIndex, reason: conflict.reason });
    }
  }
  return conflicts;
}

function sizeAndCountReasons(
  diff: string,
  files: readonly PatchFileChange[],
  totalChangedLines: number,
  policy: InspectionPolicy,
  totalBytes: number,
): PatchRejection[] {
  const { limits, lineBreakMarkers } = policy;
  const reasons: PatchRejection[] = [];
  if (diff.trim().length > 0 && files.length === 0) {
    reasons.push({ code: "malformed", message: "diff does not contain any file changes" });
  }
  if (totalBytes > limits.maxPatchBytes) {
    reasons.push({
      code: "size-limit",
      message: `patch exceeds ${String(limits.maxPatchBytes)} bytes`,
    });
  }
  if (isBinaryDiff(diff)) {
    reasons.push({ code: "binary", message: "binary patches are not supported" });
  }
  // Only the exact word "verbatim" lifts the guard: any other value, however it got here, keeps it.
  if (lineBreakMarkers !== "verbatim" && hasEscapedDiffLineBreak(diff)) {
    reasons.push({
      code: "malformed",
      message: "diff contains escaped newline markers; use real line breaks",
    });
  }
  if (totalChangedLines > limits.maxChangedLines) {
    reasons.push({
      code: "line-limit",
      message: `changed lines exceed ${String(limits.maxChangedLines)}`,
    });
  }
  if (files.length > limits.maxFilesChanged) {
    reasons.push({
      code: "file-limit",
      message: `files changed exceed ${String(limits.maxFilesChanged)}`,
    });
  }
  return reasons;
}

function renderHeader(file: PatchFileChange): readonly string[] {
  if (file.kind === "create") {
    return ["--- /dev/null", `+++ b/${file.path}`];
  }
  if (file.kind === "delete") {
    return [`--- a/${file.path}`, "+++ /dev/null"];
  }
  return [`--- a/${file.path}`, `+++ b/${file.path}`];
}

function renderParsedPatch(files: readonly PatchFileChange[]): string {
  const lines: string[] = [];
  for (const file of files) {
    lines.push(...renderHeader(file));
    for (const hunk of file.hunks) {
      lines.push(
        `@@ -${String(hunk.oldStart)},${String(hunk.oldLines)} +${String(
          hunk.newStart,
        )},${String(hunk.newLines)} @@`,
        ...hunk.lines,
      );
    }
  }
  return lines.join("\n");
}

function normalizeProjectionPath(path: string): string {
  return path
    .replaceAll("\\", "/")
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== ".")
    .join("/");
}

function projectionPathIsContained(path: string): boolean {
  if (path.length === 0 || path.startsWith("/") || /^[A-Za-z]:/u.test(path)) return false;
  return !path.split(/[/\\]/u).includes("..");
}

function projectionFailure(message: string): never {
  throw new PatchValidationError("patch projection failed", [{ code: "malformed", message }], []);
}

export function projectValidatedPatch(
  validation: PatchValidation,
  selectedPaths: readonly string[],
): string {
  if (!validation.ok) {
    throw new PatchValidationError(
      "source patch must pass full validation before projection",
      validation.reasons,
      validation.conflicts,
    );
  }
  if (selectedPaths.length === 0 || !selectedPaths.every(projectionPathIsContained)) {
    return projectionFailure("selected paths must be a non-empty contained path list");
  }
  const available = validation.files.map((file) => normalizeProjectionPath(file.path));
  const selected = selectedPaths.map(normalizeProjectionPath);
  if (new Set(available).size !== available.length || new Set(selected).size !== selected.length) {
    return projectionFailure("patch projection paths must be unique after normalization");
  }
  const selectedSet = new Set(selected);
  if (selected.some((path) => !available.includes(path))) {
    return projectionFailure("selected paths must belong to the validated patch");
  }
  return renderParsedPatch(
    validation.files.filter((file) => selectedSet.has(normalizeProjectionPath(file.path))),
  );
}

export interface ValidateDeps {
  readonly fs?: WorkspaceFs | undefined;
  readonly limits?: PatchLimits | undefined;
  // When true (set only after explicit user confirmation), a create whose target already exists is a
  // replacement rather than a conflict (Issue #1204 AC7/AC14). Default false = no-silent-overwrite.
  readonly allowOverwrite?: boolean | undefined;
  // See PatchLineBreakMarkers: `"verbatim"` only for a diff the caller rendered itself from a governed
  // read of the real file. Default `"reject"`.
  readonly lineBreakMarkers?: PatchLineBreakMarkers | undefined;
}

export interface PatchInspectionFile {
  readonly change: PatchFileChange;
  /**
   * The text the diff addresses, and `outcome.content` what it makes of it: for a file with a UTF-8
   * byte order mark and a diff that does not spell it (`byteOrderMark: "signature"`), the text
   * without the mark, which the write puts back in front.
   */
  readonly original: string | undefined;
  readonly outcome: ApplyOutcome;
  /** SHA-256 of the file's decoded text without a byte order mark; the empty text when absent. */
  readonly sourceContentHash: string;
  readonly sourceVersion?: EditorDocumentVersion | undefined;
  readonly byteOrderMark: PatchByteOrderMark;
}

export interface PatchInspection {
  readonly validation: PatchValidation;
  readonly files: readonly PatchInspectionFile[] | null;
}

interface ParsedDiff {
  readonly files: readonly PatchFileChange[];
  readonly effectiveDiff: string;
  readonly normalized: boolean;
}

function parseDiffForValidation(diff: string): ParsedDiff {
  try {
    return { files: parseUnifiedDiff(diff).files, effectiveDiff: diff, normalized: false };
  } catch (error) {
    if (!(error instanceof PatchParseError)) {
      throw error;
    }
    const normalizedDiff = normalizeUnifiedDiffHunks(diff);
    if (normalizedDiff === diff) {
      throw error;
    }
    return {
      files: parseUnifiedDiff(normalizedDiff).files,
      effectiveDiff: normalizedDiff,
      normalized: true,
    };
  }
}

function malformedValidation(diff: string, error: unknown): PatchValidation {
  const message = error instanceof PatchParseError ? error.message : "unparseable diff";
  return {
    ok: false,
    files: [],
    totalChangedLines: 0,
    totalBytes: Buffer.byteLength(diff, "utf8"),
    reasons: [{ code: "malformed", message }],
    conflicts: [],
  };
}

interface ValidationResultInput {
  readonly diff: string;
  readonly effectiveDiff: string;
  readonly files: readonly PatchFileChange[];
  readonly totalChangedLines: number;
  readonly reasons: readonly PatchRejection[];
  readonly conflicts: readonly PatchConflict[];
}

function validationResult(input: ValidationResultInput): PatchValidation {
  return {
    ok: input.reasons.length === 0 && input.conflicts.length === 0,
    files: input.files,
    totalChangedLines: input.totalChangedLines,
    totalBytes: Buffer.byteLength(input.effectiveDiff, "utf8"),
    ...(input.effectiveDiff === input.diff ? {} : { normalizedDiff: input.effectiveDiff }),
    reasons: input.reasons,
    conflicts: input.conflicts,
  };
}

type SourcePreparation =
  | { readonly ok: true; readonly sources: ReadonlyMap<string, SourceSnapshot> }
  | { readonly ok: false; readonly rejection: PatchRejection };

function prepareValidationSources(
  workspace: WorkspaceInfo,
  fs: WorkspaceFs,
  files: readonly PatchFileChange[],
): SourcePreparation {
  try {
    return { ok: true, sources: prepareSources(workspace, fs, files) };
  } catch (error) {
    if (error instanceof SourceReadError) {
      return { ok: false, rejection: error.rejection };
    }
    throw error;
  }
}

function validationReasons(
  workspace: WorkspaceInfo,
  fs: WorkspaceFs,
  policy: InspectionPolicy,
  parsed: ParsedDiff,
  totalChangedLines: number,
): PatchRejection[] {
  const totalBytes = Buffer.byteLength(parsed.effectiveDiff, "utf8");
  return [
    ...sizeAndCountReasons(
      parsed.effectiveDiff,
      parsed.files,
      totalChangedLines,
      policy,
      totalBytes,
    ),
    ...collectPathReasons(workspace, fs, parsed.files),
  ];
}

function patchInspectionFile(
  change: PatchFileChange,
  sources: ReadonlyMap<string, SourceSnapshot>,
  allowOverwrite: boolean,
): PatchInspectionFile {
  const source = sources.get(change.path);
  if (source === undefined) {
    throw new Error("patch source inspection invariant failed");
  }
  const view = sourceTextView(change, source.content);
  return {
    change,
    original: view.text,
    outcome: computeFileContent(change, view.text, allowOverwrite),
    sourceContentHash: source.sourceContentHash,
    ...(source.sourceVersion === undefined ? {} : { sourceVersion: source.sourceVersion }),
    byteOrderMark: view.byteOrderMark,
  };
}

function rejectedInspection(
  diff: string,
  parsed: ParsedDiff,
  totalChangedLines: number,
  reasons: readonly PatchRejection[],
): PatchInspection {
  return {
    validation: validationResult({
      diff,
      effectiveDiff: parsed.effectiveDiff,
      files: parsed.files,
      totalChangedLines,
      reasons,
      conflicts: [],
    }),
    files: null,
  };
}

function completeInspection(
  workspace: WorkspaceInfo,
  fs: WorkspaceFs,
  policy: InspectionPolicy,
  diff: string,
  parsed: ParsedDiff,
): PatchInspection {
  const { allowOverwrite } = policy;
  const files = parsed.files;
  const totalChangedLines = files.reduce((sum, f) => sum + f.addedLines + f.removedLines, 0);
  const initialReasons = validationReasons(workspace, fs, policy, parsed, totalChangedLines);
  if (initialReasons.length > 0) {
    return rejectedInspection(diff, parsed, totalChangedLines, initialReasons);
  }
  const prepared = prepareValidationSources(workspace, fs, files);
  if (!prepared.ok) {
    return rejectedInspection(diff, parsed, totalChangedLines, [prepared.rejection]);
  }
  const alignedFiles = alignHunksToCurrentContent(files, prepared.sources);
  const aligned = alignedFiles.some((file, index) => file !== files[index]);
  const effectiveDiff = parsed.normalized || aligned ? renderParsedPatch(alignedFiles) : diff;
  const reasons = unanchoredModifyReasons(alignedFiles);
  const conflicts =
    reasons.length === 0 ? collectConflicts(alignedFiles, prepared.sources, allowOverwrite) : [];
  return {
    validation: validationResult({
      diff,
      effectiveDiff,
      files: alignedFiles,
      totalChangedLines,
      reasons,
      conflicts,
    }),
    files: alignedFiles.map((file) => patchInspectionFile(file, prepared.sources, allowOverwrite)),
  };
}

export function inspectPatch(
  workspace: WorkspaceInfo,
  diff: string,
  deps: ValidateDeps = {},
): PatchInspection {
  const fs = deps.fs ?? nodeWorkspaceFs;
  const policy: InspectionPolicy = {
    limits: deps.limits ?? DEFAULT_PATCH_LIMITS,
    allowOverwrite: deps.allowOverwrite ?? false,
    lineBreakMarkers: deps.lineBreakMarkers ?? "reject",
  };
  try {
    return completeInspection(workspace, fs, policy, diff, parseDiffForValidation(diff));
  } catch (error) {
    return { validation: malformedValidation(diff, error), files: null };
  }
}

export function validatePatch(
  workspace: WorkspaceInfo,
  diff: string,
  deps: ValidateDeps = {},
): PatchValidation {
  return inspectPatch(workspace, diff, deps).validation;
}

function renderFileLine(file: PatchFileChange): string {
  return `${file.kind} ${file.path} (+${String(file.addedLines)} -${String(file.removedLines)})`;
}

// Lists at most `maxEntries` lines of one kind and names how many it left out.
function listedLines(lines: readonly string[], maxEntries: number, what: string): string[] {
  if (lines.length <= maxEntries) return [...lines];
  return [...lines.slice(0, maxEntries), `… ${String(lines.length - maxEntries)} more ${what}`];
}

// Human-readable preview returned by propose_patch. NEVER writes. Lists per-file +/- counts,
// any rejection reasons, and any conflicts so the reviewer sees exactly what apply would do.
// `maxEntries` bounds each list (files, reasons, conflicts) for a caller whose output has a size
// ceiling; the header always counts every file.
export function renderDryRun(
  validation: PatchValidation,
  maxEntries = Number.POSITIVE_INFINITY,
): string {
  const header = validation.ok
    ? `PATCH OK — ${String(validation.files.length)} file(s), ${String(validation.totalChangedLines)} changed line(s)`
    : "PATCH REJECTED";
  const fileLines = validation.files.map(renderFileLine);
  const reasonLines = validation.reasons.map((r) => {
    const pathSuffix = r.path === undefined ? "" : ` (${r.path})`;
    return `reject[${r.code}]: ${r.message}${pathSuffix}`;
  });
  const conflictLines = validation.conflicts.map(
    (c) => `conflict: ${c.path} hunk#${String(c.hunkIndex)}: ${c.reason}`,
  );
  return [
    header,
    ...listedLines(fileLines, maxEntries, "file(s)"),
    ...listedLines(reasonLines, maxEntries, "rejection(s)"),
    ...listedLines(conflictLines, maxEntries, "conflict(s)"),
  ].join("\n");
}

// The entries of one list the propose_patch result names; the rest are counted.
const PROPOSAL_LISTED_ENTRIES = 50;

function proposalSummary(validation: PatchValidation, listed: number): Record<string, unknown> {
  return {
    ok: validation.ok,
    totalBytes: validation.totalBytes,
    totalChangedLines: validation.totalChangedLines,
    fileCount: validation.files.length,
    files: validation.files.slice(0, listed).map((file) => ({
      path: file.path,
      kind: file.kind,
      addedLines: file.addedLines,
      removedLines: file.removedLines,
    })),
    reasonCount: validation.reasons.length,
    reasons: validation.reasons.slice(0, listed),
    conflictCount: validation.conflicts.length,
    conflicts: validation.conflicts.slice(0, listed),
  };
}

/**
 * The model-facing result of propose_patch. A patch may now be as large as the shared governed cap,
 * and the result of a legacy catalog tool is one string of at most
 * `TOOL_CATALOG_LIMITS.maxStringBytes`, so the result carries the verdict, the counts and a bounded
 * list of files, rejections and conflicts, never the hunks or the normalized diff: the model sent
 * those and does not need them back. A result that would still exceed the ceiling (very long paths)
 * is reduced to the counts alone.
 */
export function renderPatchProposal(validation: PatchValidation): string {
  const full = JSON.stringify({
    validation: proposalSummary(validation, PROPOSAL_LISTED_ENTRIES),
    preview: renderDryRun(validation, PROPOSAL_LISTED_ENTRIES),
  });
  if (Buffer.byteLength(full, "utf8") <= TOOL_CATALOG_LIMITS.maxStringBytes) return full;
  return JSON.stringify({
    validation: proposalSummary(validation, 0),
    preview: renderDryRun(validation, 0),
  });
}

// ─── Inverse patch (guarded revert proposal — Issue #1204) ──────────────────────────────────────
// Produces the unified diff that exactly undoes `diff`, for a guarded revert proposal the user reviews
// and re-applies after a failed post-apply verification. The transformation is pure and lossless: a
// create becomes a delete (and vice-versa), and a modify swaps its old/new line ranges and its +/-
// markers. Applied to the post-apply content, the inverse restores the pre-apply state. Throws
// PatchParseError on an unparseable diff (the caller already validated/applied the forward diff).

function invertHunkLine(line: string): string {
  const marker = line.charAt(0);
  if (marker === "+") {
    return `-${line.slice(1)}`;
  }
  if (marker === "-") {
    return `+${line.slice(1)}`;
  }
  return line;
}

function invertHunk(hunk: PatchHunk): PatchHunk {
  return {
    oldStart: hunk.newStart,
    oldLines: hunk.newLines,
    newStart: hunk.oldStart,
    newLines: hunk.oldLines,
    lines: hunk.lines.map(invertHunkLine),
  };
}

const INVERSE_KIND: Readonly<Record<PatchChangeKind, PatchChangeKind>> = {
  create: "delete",
  delete: "create",
  modify: "modify",
};

function invertFileChange(file: PatchFileChange): PatchFileChange {
  return {
    path: file.path,
    kind: INVERSE_KIND[file.kind],
    hunks: file.hunks.map(invertHunk),
    addedLines: file.removedLines,
    removedLines: file.addedLines,
  };
}

export function invertPatch(diff: string): string {
  const parsed = parseUnifiedDiff(diff);
  return renderParsedPatch(parsed.files.map(invertFileChange));
}

function hasCreateOverwrite(
  workspace: WorkspaceInfo,
  fs: WorkspaceFs,
  files: readonly PatchFileChange[],
): boolean {
  const creates = files.filter((file) => file.kind === "create");
  const sources = prepareSources(workspace, fs, creates);
  return creates.some((file) => sources.get(file.path)?.content !== undefined);
}

function throwPatchSourceValidation(error: unknown): never {
  if (error instanceof SourceReadError) {
    throw new PatchValidationError("patch failed validation", [error.rejection], []);
  }
  throw error;
}

// Builds a guarded restore proposal only when the diff needed for restoration is already content-safe.
// For normal creates, modifies, and deletes, `invertPatch` contains only content that was already in the
// reviewed forward diff. For explicit create-over-existing overwrites, a faithful restore would need the
// undisclosed pre-existing file body; returning it would create a read/exfiltration path, and returning a
// delete would destroy the pre-existing file. In that case no restore diff is emitted.
export function buildRestorePatch(
  workspace: WorkspaceInfo,
  diff: string,
  deps: ValidateDeps = {},
): string | undefined {
  const fs = deps.fs ?? nodeWorkspaceFs;
  const allowOverwrite = deps.allowOverwrite ?? false;
  const validation = validatePatch(workspace, diff, {
    fs,
    allowOverwrite,
    lineBreakMarkers: deps.lineBreakMarkers,
    ...(deps.limits ? { limits: deps.limits } : {}),
  });
  if (!validation.ok) {
    throw new PatchValidationError(
      "patch failed validation",
      validation.reasons,
      validation.conflicts,
    );
  }
  if (allowOverwrite) {
    try {
      if (hasCreateOverwrite(workspace, fs, validation.files)) {
        return undefined;
      }
    } catch (error) {
      return throwPatchSourceValidation(error);
    }
  }
  return invertPatch(validation.normalizedDiff ?? diff);
}

type RollbackOutcome = "not-written" | "restored" | "incomplete";

export interface ApplyDeps {
  /**
   * Invoked after all restoration attempts, only on a failed commit. `restorationError` is why a
   * file could not be restored; the thrown error keeps the cause of the failed commit itself.
   */
  readonly onRollback?:
    ((outcome: RollbackOutcome, restorationError?: unknown) => void) | undefined;
  readonly cleanupStore?: PatchCleanupStore | undefined;
  readonly onCleanup?: PatchCleanupReporter | undefined;
  /** Trusted live admission check for forward effects; rollback is required remediation. */
  readonly beforeEffect?: (() => boolean) | undefined;
  readonly applyEnabled: boolean;
  readonly signal: AbortSignal;
  readonly fs?: WorkspaceFs | undefined;
  readonly writer?: WorkspaceWriter | undefined;
  readonly limits?: PatchLimits | undefined;
  // When true (set only after explicit user confirmation), a create whose target already exists is a
  // replacement rather than a conflict (Issue #1204 AC7/AC14). Default false = no-silent-overwrite.
  readonly allowOverwrite?: boolean | undefined;
  // See PatchLineBreakMarkers: `"verbatim"` only for a diff the caller rendered itself from a governed
  // read of the real file. Default `"reject"`.
  readonly lineBreakMarkers?: PatchLineBreakMarkers | undefined;
}

interface PlannedWrite {
  readonly path: string;
  readonly absolute: string;
  readonly kind: "create" | "modify" | "delete";
  readonly newContent: string | null;
  readonly original: string | undefined;
  readonly sourceStat: WorkspaceStat | undefined;
}

function requiredSource(
  sources: ReadonlyMap<string, SourceSnapshot>,
  path: string,
): SourceSnapshot {
  const source = sources.get(path);
  if (source === undefined) {
    return sourceReadFailure(path, "path-denied", "source file could not be inspected safely");
  }
  return source;
}

function plannedWrite(
  file: PatchFileChange,
  source: SourceSnapshot,
  allowOverwrite: boolean,
): PlannedWrite {
  const view = sourceTextView(file, source.content);
  const outcome = computeFileContent(file, view.text, allowOverwrite);
  if (outcome.conflicts.length > 0) {
    throw new PatchValidationError(
      "patch failed commit-time validation",
      [],
      outcome.conflicts.map((conflict) => ({ path: file.path, ...conflict })),
    );
  }
  return {
    path: file.path,
    absolute: source.absolute,
    kind: file.kind,
    // A retained byte order mark goes back in front of the text the diff produced; the rollback
    // restores the raw original, mark and all.
    newContent: outcome.content === null ? null : `${view.signature}${outcome.content}`,
    original: source.content,
    sourceStat: source.stat,
  };
}

function planWrites(
  workspace: WorkspaceInfo,
  fs: WorkspaceFs,
  signal: AbortSignal,
  files: readonly PatchFileChange[],
  allowOverwrite: boolean,
): readonly PlannedWrite[] {
  try {
    const sources = prepareSources(workspace, fs, files, signal);
    return files.map((file) =>
      plannedWrite(file, requiredSource(sources, file.path), allowOverwrite),
    );
  } catch (error) {
    return throwPatchSourceValidation(error);
  }
}

interface CompletedWrite {
  readonly plan: PlannedWrite;
  readonly retained?: RetainedChange | undefined;
}

// Older injected writers may record an effect or edit the existing file in place. Never infer
// ownership of a new file from its name. Recheck even an in-place effect before writing it back.
function inPlaceUndo(
  writer: WorkspaceWriter,
  fs: WorkspaceFs,
  plan: PlannedWrite,
): RetainedChange | undefined {
  const { absolute, original, sourceStat } = plan;
  if (original === undefined || sourceStat?.fileIdentity === undefined) return undefined;
  const observed = fs.stat(absolute);
  if (observed.fileIdentity !== sourceStat.fileIdentity || observed.hardLinkCount !== 1)
    return undefined;
  const canonical = fs.realPath(absolute);
  return {
    restore(): void {
      const max = Math.max(Buffer.byteLength(original), Buffer.byteLength(plan.newContent ?? ""));
      const read = fs.readFileUtf8SameDescriptor?.(absolute, max, "reject", observed);
      if (
        read === undefined ||
        (read.rawText !== original && read.rawText !== plan.newContent) ||
        !isWorkspacePathSnapshotCurrent(fs, absolute, canonical, observed)
      ) {
        throw new Error("could not verify the in-place write");
      }
      writer.writeFileUtf8(absolute, original);
    },
  };
}

function writePrecondition(
  fs: WorkspaceFs,
  plan: PlannedWrite,
): (when?: "after-failure") => boolean {
  const { absolute, sourceStat } = plan;
  if (sourceStat === undefined)
    return (when) =>
      when === "after-failure" && process.platform === "win32"
        ? confirmedVacancy(fs, absolute)
        : !fs.exists(absolute);
  const canonical = fs.realPath(absolute);
  const current = (): boolean =>
    isWorkspacePathSnapshotCurrent(fs, absolute, canonical, sourceStat);
  if (process.platform !== "win32" || plan.kind === "delete") return current;
  return (when) =>
    current() &&
    (when !== "after-failure" || (confirmedOriginalBytes(fs, canonical, plan) && current()));
}

// A failed Windows publication can leave a private staging file. Verify the destination
// independently before reporting no write. exists() also answers false on access errors.
function confirmedVacancy(fs: WorkspaceFs, path: string): boolean {
  try {
    fs.stat(path);
    return false;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ENOENT";
  }
}

function confirmedOriginalBytes(fs: WorkspaceFs, path: string, plan: PlannedWrite): boolean {
  if (plan.original === undefined || !plan.sourceStat?.fileIdentity) return false;
  try {
    const bytes = Buffer.from(plan.original, "utf8");
    const read = fs.readFileUtf8WithinRootSameDescriptor?.(
      dirname(path),
      path,
      bytes.length,
      "reject",
      "complete",
    );
    return (
      read?.bytes?.equals(bytes) === true && read.stat.fileIdentity === plan.sourceStat.fileIdentity
    );
  } catch (cause) {
    throw new IncompleteWriteError("could not verify the original after refusal", { cause });
  }
}

function completionWithoutReceipt(
  writer: WorkspaceWriter,
  fs: WorkspaceFs,
  plan: PlannedWrite,
): CompletedWrite {
  if (plan.kind === "delete") return { plan };
  try {
    return { plan, retained: inPlaceUndo(writer, fs, plan) };
  } catch (cause) {
    throw new IncompleteWriteError("could not bind the in-place write", { cause });
  }
}

type RetainDirectory = NonNullable<Parameters<WorkspaceWriter["mkdirp"]>[1]>;

function applyOne(
  writer: WorkspaceWriter,
  fs: WorkspaceFs,
  plan: PlannedWrite,
  requireEffect: () => void,
  done: CompletedWrite[],
  onCleanup: ApplyDeps["onCleanup"],
  retainDirectory: RetainDirectory,
): void {
  requireEffect();
  const before = done.length;
  const retain = (retained: RetainedChange): void => {
    // Record the effect before a wrapper around the writer can fail.
    done.push({ plan, retained });
  };
  if (plan.kind !== "delete") {
    const dir = plan.absolute.replace(/[/\\][^/\\]*$/, "");
    writer.mkdirp(dir, retainDirectory);
    requireEffect();
  }
  const unchanged = writePrecondition(fs, plan);
  if (!unchanged()) throw new Error("patch target changed before publication");
  try {
    if (plan.kind === "delete") {
      if (plan.sourceStat === undefined) throw new Error("missing deletion source");
      writer.remove(plan.absolute, { expected: plan.sourceStat, original: plan.original, retain });
    } else {
      writer.writeFileUtf8(plan.absolute, plan.newContent ?? "", {
        expected: plan.sourceStat,
        original: plan.original,
        onCleanup,
        retain,
      });
    }
  } catch (cause) {
    // An adapter that failed without forwarding retention may already have published.
    if (done.length === before && !unchanged("after-failure")) {
      throw new IncompleteWriteError("could not confirm publication", { cause });
    }
    throw cause;
  }
  if (done.length === before) done.push(completionWithoutReceipt(writer, fs, plan));
}

function rollback(done: readonly CompletedWrite[], error: unknown): RollbackOutcome {
  // The stack runs every restoration in reverse order even if earlier attempts throw.
  // Only after the last attempt may the caller report an incomplete restoration.
  const undo = new DisposableStack();
  let complete = !(error instanceof IncompleteWriteError);
  for (const { retained } of done) {
    if (retained === undefined) complete = false;
    else
      undo.defer(() => {
        retained.restore();
      });
  }
  undo.dispose();
  if (!complete) return "incomplete";
  // Verify every retained snapshot above. Only published effects required restoration.
  const published = done.some(({ retained }) => retained?.verificationOnly !== true);
  return published ? "restored" : "not-written";
}

function commit(
  writer: WorkspaceWriter,
  fs: WorkspaceFs,
  plans: readonly PlannedWrite[],
  requireEffect: () => void,
  {
    onRollback,
    onCleanup,
    cleanupStore,
  }: Pick<ApplyDeps, "onRollback" | "onCleanup" | "cleanupStore">,
  root: string,
  retainDirectory: RetainDirectory,
): readonly CompletedWrite[] {
  const done: CompletedWrite[] = [];
  let path = "";
  try {
    for (const plan of plans) {
      path = plan.path;
      applyOne(writer, fs, plan, requireEffect, done, onCleanup, retainDirectory);
      requireEffect();
    }
    return done;
  } catch (error) {
    // Restoration must remain possible after authority expiry or cancellation.
    let outcome: RollbackOutcome;
    let report = onRollback;
    try {
      outcome = rollback(done, error);
    } catch (restorationError) {
      outcome = "incomplete";
      const cause = firstFailure(restorationError);
      report = (failed): void => onRollback?.(failed, cause);
    }
    reportPendingAliases(done, root, cleanupStore, onCleanup, outcome === "incomplete");
    return reportRollback(error, path, outcome, report);
  }
}

// Several files that could not be restored arrive as one SuppressedError, which names no cause. The
// first failure does.
function firstFailure(error: unknown): unknown {
  let first = error;
  while (first instanceof SuppressedError) first = first.suppressed;
  return first;
}

function reportRollback(
  error: unknown,
  path: string,
  outcome: RollbackOutcome,
  onRollback: ApplyDeps["onRollback"],
): never {
  return notifyRollback(rollbackError(error, path, outcome), outcome, onRollback);
}

function notifyRollback(
  error: unknown,
  outcome: RollbackOutcome,
  onRollback: ApplyDeps["onRollback"],
): never {
  try {
    onRollback?.(outcome);
  } catch {
    // Reporting runs last. Even a faulty observer cannot replace the original failure.
    throw error;
  }
  throw error;
}

function rollbackError(error: unknown, path: string, outcome: RollbackOutcome): Error {
  const rollbackIncomplete = outcome === "incomplete";
  if (!rollbackIncomplete && error instanceof CommandCancelledError) return error;
  const restored =
    outcome === "not-written" ? "apply failed, no files written" : "apply failed, rolled back";
  const message = rollbackIncomplete ? "apply failed, rollback incomplete" : restored;
  return new PatchApplyError(message, path, [], { cause: error, rollbackIncomplete });
}

function patchEffectGuard(signal: AbortSignal, beforeEffect?: () => boolean): () => void {
  return (): void => {
    if (signal.aborted || beforeEffect?.() === false) {
      throw new CommandCancelledError("apply cancelled during write phase");
    }
  };
}

function summarize(plans: readonly PlannedWrite[]): PatchApplyResult {
  return {
    changedFiles: plans.map((p) => p.path),
    created: plans.filter((p) => p.kind === "create").map((p) => p.path),
    deleted: plans.filter((p) => p.kind === "delete").map((p) => p.path),
  };
}

function patchWriters(
  root: string,
  writer: WorkspaceWriter | undefined,
): {
  writer: WorkspaceWriter;
  local?: ReturnType<typeof createContainedNodeWorkspaceWriter>;
} {
  if (writer) return { writer };
  const local = createContainedNodeWorkspaceWriter(root);
  return { writer: local, local };
}

// Even an SQLite commit or observer failure after verified publication must never
// turn a completed edit into a request to repeat that edit.
function cleanupWarning(
  result: PatchApplyResult,
  error: unknown,
  report: ApplyDeps["onCleanup"],
): PatchApplyResult {
  const previous = result.cleanup ?? { pendingCount: 0, storeFailureCount: 0, recoveredCount: 0 };
  const cleanup = { ...previous, storeFailureCount: previous.storeFailureCount + 1 };
  try {
    report?.({ ...cleanup }, error);
  } catch {
    return { ...result, cleanup: { ...cleanup, reportFailed: true } };
  }
  return { ...result, cleanup };
}

function reportReservationFailure(report: ApplyDeps["onCleanup"], error: unknown): void {
  try {
    report?.({ pendingCount: 0, storeFailureCount: 1, recoveredCount: 0 }, error);
  } catch {
    throw error;
  }
}

function preservePublicationFailure(
  error: unknown,
  release: () => void,
  report: ApplyDeps["onCleanup"],
): never {
  try {
    release();
  } catch (cleanupError) {
    try {
      report?.({ pendingCount: 0, recoveredCount: 0, storeFailureCount: 1 }, cleanupError);
    } catch {
      // The write or rollback failed first. A faulty observer cannot replace that outcome.
    }
  }
  throw error;
}

function withDurableCleanup(
  result: PatchApplyResult | undefined,
  cleanup: PatchApplyResult["cleanup"],
): PatchApplyResult | undefined {
  return result === undefined || cleanup === undefined ? result : { ...result, cleanup };
}

function publicationSkipped(deps: ApplyDeps): never {
  const error = new Error("patch staging did not invoke publication");
  return notifyRollback(error, "not-written", deps.onRollback);
}

// After verification, a temporary cleanup error cannot refuse publication or revoke the proof needed
// for durable cleanup. It is reported where it happens and counted once publication has settled.
function releasePublishedTemps(
  release: () => void,
  reportStoreFailure: ReturnType<typeof storeFailureReporter>,
): { readonly reportFailed: boolean } | undefined {
  try {
    release();
    return undefined;
  } catch (cause) {
    return { reportFailed: reportStoreFailure(cause)?.reportFailed === true };
  }
}

function finishWindowsPublication(
  result: PatchApplyResult | undefined,
  releaseFailure: { readonly reportFailed: boolean } | undefined,
  deps: ApplyDeps,
): PatchApplyResult {
  if (result === undefined) return publicationSkipped(deps);
  if (releaseFailure === undefined) return result;
  const previous = result.cleanup ?? { pendingCount: 0, storeFailureCount: 0, recoveredCount: 0 };
  const cleanup = { ...previous, storeFailureCount: previous.storeFailureCount + 1 };
  return {
    ...result,
    cleanup: releaseFailure.reportFailed ? { ...cleanup, reportFailed: true } : cleanup,
  };
}

function temporaryRelease(
  temps: DisposableStack,
  records: Parameters<typeof forgetAbsentReservations>[0],
  store: Parameters<typeof forgetAbsentReservations>[1],
): () => void {
  return (): void => {
    temps.dispose();
    forgetAbsentReservations(records, store);
  };
}

function publishWindowsPatch(
  local: ReturnType<typeof createContainedNodeWorkspaceWriter> | undefined,
  plans: readonly PlannedWrite[],
  deps: ApplyDeps,
  requireEffect: () => void,
  publish: (deferCleanup?: (finish: () => PatchApplyResult["cleanup"]) => void) => PatchApplyResult,
  retain: RetainDirectory,
): PatchApplyResult {
  const store = deps.cleanupStore;
  if (!local || !store?.windows) return publish();
  using temps = new DisposableStack();
  let result: PatchApplyResult | undefined;
  const publication = { started: false };
  let releaseFailure: { readonly reportFailed: boolean } | undefined;
  try {
    const records = local.prepareWindows(plans, requireEffect, temps, deps.onCleanup, retain);
    requireEffect();
    try {
      store.windows.run(
        records,
        (afterDurableCommit) => {
          publication.started = true;
          const releaseTemps = temporaryRelease(temps, records, store);
          try {
            result = publish((finish) => {
              afterDurableCommit(() => {
                result = withDurableCleanup(result, finish());
              });
            });
          } catch (error) {
            preservePublicationFailure(error, releaseTemps, deps.onCleanup);
          }
          releaseFailure = releasePublishedTemps(
            releaseTemps,
            storeFailureReporter(deps.onCleanup),
          );
        },
        storeFailureReporter(deps.onCleanup),
      );
    } catch (error) {
      if (!publication.started) reportReservationFailure(deps.onCleanup, error);
      throw error;
    }
  } catch (error) {
    if (result !== undefined) result = cleanupWarning(result, error, deps.onCleanup);
    else if (publication.started) throw error;
    else return notifyRollback(error, "not-written", deps.onRollback);
  }
  return finishWindowsPublication(result, releaseFailure, deps);
}

interface DirectoryRollback {
  readonly retain: RetainDirectory;
  readonly receipt: NonNullable<ApplyDeps["onRollback"]>;
}

function rollbackNewDirectories(
  onRollback: ApplyDeps["onRollback"],
  write: (directories: DirectoryRollback) => PatchApplyResult,
): PatchApplyResult {
  const dirs = new DisposableStack();
  let effect: { outcome: RollbackOutcome; cause: unknown } | undefined;
  try {
    return write({
      retain: (remove) => {
        dirs.defer(remove);
      },
      receipt: (outcome, cause) => {
        effect = { outcome, cause };
      },
    });
  } catch (error) {
    // File rollback and Windows staging cleanup have both unwound before the parent directories.
    try {
      dirs.dispose();
    } catch (directoryError) {
      return reportRollback(error, "", "incomplete", () =>
        onRollback?.("incomplete", firstFailure(directoryError)),
      );
    }
    const restored = effect;
    if (restored === undefined) throw error;
    return notifyRollback(error, restored.outcome, (outcome) => {
      if (restored.cause === undefined) onRollback?.(outcome);
      else onRollback?.(outcome, restored.cause);
    });
  }
}

// Applies a validated patch atomically. Fail-closed: no write unless applyEnabled === true.
// Order: gate → validate → abort check → plan (pure) → write with multi-file rollback.
export function applyPatch(
  workspace: WorkspaceInfo,
  diff: string,
  deps: ApplyDeps,
): PatchApplyResult {
  if (!deps.applyEnabled) {
    throw new PatchApplyDisabledError("apply is disabled (applyEnabled is false)");
  }
  const { signal, beforeEffect } = deps;
  const requireEffect = patchEffectGuard(signal, beforeEffect);
  const fs = deps.fs ?? nodeWorkspaceFs;
  const { writer, local } = patchWriters(workspace.root, deps.writer);
  const allowOverwrite = deps.allowOverwrite ?? false;
  const validation = validatePatch(workspace, diff, {
    fs,
    allowOverwrite,
    lineBreakMarkers: deps.lineBreakMarkers,
    ...(deps.limits ? { limits: deps.limits } : {}),
  });
  if (!validation.ok) {
    throw new PatchValidationError(
      "patch failed validation",
      validation.reasons,
      validation.conflicts,
    );
  }
  if (signal.aborted) {
    throw new CommandCancelledError("apply cancelled before write phase");
  }
  const plans = planWrites(workspace, fs, signal, validation.files, allowOverwrite);
  return rollbackNewDirectories(deps.onRollback, ({ retain, receipt }) => {
    const scoped = { ...deps, onRollback: receipt };
    const publish: Parameters<typeof publishWindowsPatch>[4] = (deferCleanup) => {
      const done = commit(writer, fs, plans, requireEffect, scoped, workspace.root, retain);
      // Past the final guard every effect has committed. A discard may already have destroyed
      // its rollback copy, so no cleanup or reporting outcome can re-enter rollback.
      const cleanup = discardCommittedWrites(
        workspace.root,
        writer,
        done,
        requireEffect,
        scoped,
        deferCleanup,
      );
      return cleanup === undefined ? summarize(plans) : { ...summarize(plans), cleanup };
    };
    return process.platform === "win32"
      ? publishWindowsPatch(local, plans, scoped, requireEffect, publish, retain)
      : publish();
  });
}
