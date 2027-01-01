import { MAX_RECURSIVE_TEXT_FILE_BYTES } from "@oscharko-dev/keiko-contracts/runtime/workspace-contract-primitives";
// Read-only filesystem browser for the desktop Files widget. The browser receives
// preview or editor content; every request is contained inside a selected root after
// realpath resolution.

import type { IncomingMessage } from "node:http";
import { createWorkspaceMutexRegistry, fileWriteKeys } from "./task-workspace/mutex.js";
import { recordManagedRootRequestDenial } from "./workspace-root-denial-log.js";
import { recordFilesSearchCompleted } from "./files-search-activity.js";

// One registry per server process: same-process turn order for the verify→write region below
// (KEIKO-0495). It composes with, never replaces, the persisted advisory WorkspaceLock.
const fileWriteMutex = createWorkspaceMutexRegistry();
import type { Dirent, Stats } from "node:fs";
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { TextDecoder } from "node:util";
import {
  cp,
  lstat,
  mkdir,
  opendir,
  open,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  posix as pathPosix,
  relative,
  resolve,
} from "node:path";
import { redact, sha256Hex } from "@oscharko-dev/keiko-security";
import type { EditorDocumentSession, EditorDocumentVersion } from "@oscharko-dev/keiko-contracts";
import {
  EDITOR_SESSION_SCHEMA_VERSION,
  parseEditorDocumentVersion,
} from "@oscharko-dev/keiko-contracts/runtime/editor-session";
import type {
  FilesContentResponse as FilesContentWireResponse,
  FilesPreviewResponse as FilesPreviewWireResponse,
  FilesEntryKind,
  FilesSymlinkTargetKind,
  FilesTreeEntry,
  FilesTreeResponse,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import { containsPath } from "@oscharko-dev/keiko-git";
import { notifyHostLspWorkspaceFileChanged } from "./editor/lsp/hostLanguageOperation.js";
import {
  captureEditorLocalHistorySafely,
  reKeyEditorLocalHistorySafely,
} from "./editor/localHistory/localHistoryCapture.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "./diagnostics-log.js";
import { UNKNOWN_CORRELATION_ID, correlationIdOrUnknown } from "./correlation.js";
import { recordFilesCopyRefusal, type FilesCopyRefusalStage } from "./files-copy-log.js";
import {
  DENIED_MESSAGE,
  pathDeniedAsyncRecorded,
  pathIsDenied,
  pathIsDeniedAsync,
} from "./files-deny.js";
import { errorBody } from "./route-error.js";
import { STREAMING } from "./route-outcome.js";
import type { HandlerOutcome, RouteContext, RouteResult } from "./routes.js";
import type { UiHandlerDeps } from "./deps.js";
import {
  HumanWriteGateTimeoutError,
  runHumanWorkspaceWrite,
} from "./coding-runtime/nativeWriteGate.js";
import { recordWriteGateTimeout } from "./coding-runtime/opencodeRevert.js";
import { resolveAppSessionReadAuthority } from "./coding-app-session/appSessionReadAuthority.js";
import type { Project, UiStore } from "./store/index.js";
import type { WorkspaceFs, WorkspaceStat } from "@oscharko-dev/keiko-workspace";
import {
  decodeTextFileBytes,
  isSystemNoiseEntry,
  isWindowsDriveRoot,
} from "@oscharko-dev/keiko-workspace";
import {
  WorkspaceDescriptorReadError,
  workspaceEntryAvailabilityFailure,
} from "@oscharko-dev/keiko-workspace/internal/fs";
import {
  createOrdinaryWorkspaceRootAccess,
  requiresConfiguredManagedWorkspaceAuthority,
  resolveManagedWorkspaceRootAccess,
  workspaceRootAccessOrUndefined,
  type WorkspaceRootAccess,
} from "./task-workspace/workspace-root-access.js";
import { watchByteStreamAuthority } from "./sse-write.js";
export { requiresManagedRootAuthority } from "./task-workspace/workspace-root-access.js";

const MAX_DIRECTORY_ENTRIES = 1_000;
const DEFAULT_FILE_SEARCH_LIMIT = 24;
const MAX_FILE_SEARCH_LIMIT = 50;
const MAX_FILE_SEARCH_QUERY_CHARS = 120;
const MAX_FILE_SEARCH_SCAN = 20_000;
const MAX_TEXT_PREVIEW_BYTES = 1_000_000;
const MAX_IMAGE_PREVIEW_BYTES = 3_000_000;
const STABLE_CONTENT_READ_ATTEMPTS = 3;
const TREE_CLASSIFY_CONCURRENCY = 32;
const FILE_SEARCH_CANDIDATE_CONCURRENCY = 32;
const STABLE_CONTENT_RETRY_DELAY_MS = 25;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
type FilesMetadataRedactor = UiHandlerDeps["redactor"];

const staticFilesMetadataRedactor: FilesMetadataRedactor = (value: unknown): unknown =>
  typeof value === "string" ? redact(value) : value;

// #2906 review (comment 3863185718): FilesEntryKind / FilesTreeEntry / FilesTreeResponse used to
// be redeclared here as a second, independently-drifting copy of the SAME shared wire contract
// (@oscharko-dev/keiko-contracts/bff-wire owns the canonical one, consumed directly by keiko-ui).
// Re-exported (not just imported) so every existing `from "./files.js"` import site — including
// the package barrel (index.ts) — keeps working unchanged.
export type { FilesEntryKind, FilesSymlinkTargetKind, FilesTreeEntry, FilesTreeResponse };

export interface FilesSearchResult {
  readonly root: string;
  readonly path: string;
  readonly name: string;
  readonly directory: string;
  readonly extension: string | null;
  readonly sizeBytes: number;
  readonly modifiedAt: number;
  readonly fileRole: FilesSearchFileRole;
  readonly matchQuality: FilesSearchMatchQuality;
  readonly rootKind: FilesSearchRootKind;
}

export interface FilesSearchResponse {
  readonly root: string;
  readonly query: string;
  readonly results: readonly FilesSearchResult[];
  readonly truncated: boolean;
  readonly scannedFileCount: number;
  // Locked or protected entries the filename search skipped (#4434); absent when none.
  readonly unavailableEntryCount?: number;
  // Listed entries that no longer existed when inspected (#4435); absent when none.
  readonly vanishedEntryCount?: number;
  // Windows system entries ($Recycle.Bin, desktop.ini, ...) never searched (#4437); absent when none.
  readonly systemEntryPrunedCount?: number;
}

export type FilesSearchFileRole =
  "source" | "test" | "config" | "docs" | "generated" | "asset" | "other";

export type FilesSearchMatchQuality = "exact" | "strong" | "path" | "weak";

export type FilesSearchRootKind = "selected-root" | "nested-git-root";

interface FilesPreviewBase {
  readonly root: string;
  readonly path: string;
  readonly name: string;
  readonly sizeBytes: number;
  readonly modifiedAt: number;
  readonly extension: string | null;
  readonly mime: string;
  readonly symlink: boolean;
}

export type FilesPreviewResponse = FilesPreviewWireResponse;

export type FilesContentResponse = FilesContentWireResponse;

class BodyTooLargeError extends Error {
  public constructor() {
    super("request body too large");
    this.name = "BodyTooLargeError";
  }
}

// Exported for reuse by the editor language-service route (#1198) so denied/invalid roots map to the
// same status + content-free code envelope as the files routes.
export class FilesError extends Error {
  public constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "FilesError";
  }
}

export const CODING_RUN_WRITING_MESSAGE =
  "A Coding run is still writing these files. Try again in a moment.";

/**
 * Runs a write a person made once no runtime revert write of the workspace is running
 * (`nativeWriteGate.ts`). When the runtime write does not end in time the write does not run and the
 * route answers with a retryable refusal, never a silent concurrent write.
 */
export async function runHumanWriteOrBusy<Result>(
  root: string,
  write: () => Promise<Result>,
  correlationId?: string,
): Promise<Result> {
  try {
    return await runHumanWorkspaceWrite(root, write, undefined, {
      onTimeout: (_side, waitedMs) => {
        recordWriteGateTimeout(undefined, waitedMs, correlationId);
      },
    });
  } catch (error) {
    if (error instanceof HumanWriteGateTimeoutError)
      throw new FilesError(409, "BUSY", CODING_RUN_WRITING_MESSAGE);
    throw error;
  }
}

interface ResolvedTarget {
  readonly root: string;
  readonly realRoot: string;
  readonly relativePath: string;
  readonly path: string;
  readonly stats: Stats;
  readonly symlink: boolean;
  // The resolved root's WorkspaceFs, plus the WorkspaceStat captured at THIS admission -- carried
  // alongside the plain path so a later content read can bind itself to the exact file that was
  // admitted (see readContainedBytes) instead of trusting a bare path string that a
  // parent-directory swap could redirect after admission.
  //
  // The snapshot is FULL, not device+inode alone. `WorkspaceFs.readFileBytes` re-derives it from
  // the opened descriptor and compares fileIdentity AND size, mtime, ctime and link count
  // (expectedDescriptorSnapshotMatches, keiko-workspace/src/fs.ts). ANY change to the file fails
  // that read -- an in-place edit that keeps the inode exactly as much as an inode swap. A caught
  // WorkspaceDescriptorReadError therefore means "the admitted revision is gone", which is a stale
  // session and not a retryable condition: every further attempt against the same snapshot fails
  // identically, and re-deriving the snapshot from the live path instead would accept whatever
  // inode now sits there -- the hole readContainedBytes exists to close.
  //
  // The mutation guards do NOT reuse this full snapshot: they re-prove `fileIdentity` and the
  // canonical pathname only (assertAdmittedIdentityCurrent), so a legitimate in-place edit before a
  // delete or a rename stays a delete and not a spurious 409.
  readonly fs: WorkspaceFs;
  readonly identity: WorkspaceStat;
}

// Exported for reuse by the editor language-service route (#1198): the same realpath +
// deny-list-guarded workspace-root resolution backs file reads and deterministic analysis so
// containment is single-sourced.
/**
 * Where a workspace file BELONGS, whether or not it is there (#2616). It deliberately carries no
 * absolute path: the candidate was never realpathed, so it must not be handed out in a shape that
 * a realpathed one would also fit.
 */
export interface ContainedEditorFilePath {
  readonly realRoot: string;
  readonly relativePath: string;
}

export interface ResolvedProjectRoot {
  readonly root: string;
  readonly realRoot: string;
  readonly access: WorkspaceRootAccess;
}

export interface ResolveRequestRootOptions {
  /**
   * The caller owns the managed-root response projection after canonical classification. Git uses
   * this to preserve ADR-0141 F5's content-free unavailable response instead of a Files 403.
   */
  readonly managedRootAuthority?: "authorize" | "defer-to-caller";
}

// The requested root when it names a path under Keiko's private managed-task-workspace root, or
// `undefined`. Returns the value rather than a boolean so the one place that decides "this is a
// managed-root request" is also the place that proves the root is present: the caller used to
// re-test `rootInput === null` afterwards purely to narrow the type, and that second test could
// never be true — every unspecified root has already returned through `resolveRoot` — so the
// content-free denial it recorded was unreachable (PR #3381 review).
function requestedManagedRoot(deps: UiHandlerDeps, rootInput: string | null): string | undefined {
  if (rootInput === null) return undefined;
  return requiresConfiguredManagedWorkspaceAuthority(deps, rootInput) ? rootInput : undefined;
}

/**
 * Managed-root read authority for one request: a live launcher-paired browser session, or a
 * server-built delegation context that names the one managed root its caller already admitted.
 * The delegated root must then match the canonical root exactly ({@link delegationAdmitsRoot}).
 */
export function hasManagedRootReadAuthority(deps: UiHandlerDeps, ctx: RouteContext): boolean {
  return (
    ctx.delegatedManagedRoot !== undefined ||
    // A read or a watch's re-proof is passive: it checks the session without renewing its
    // inactivity deadline, like ingress. Only explicit activity, such as a save, renews it (#4673).
    resolveAppSessionReadAuthority(deps, ctx.req, { refreshInactivity: false }) !== undefined
  );
}

/** True unless a delegation context names a different managed root than `canonicalRoot`. */
export function delegationAdmitsRoot(ctx: RouteContext, canonicalRoot: string): boolean {
  return ctx.delegatedManagedRoot === undefined || ctx.delegatedManagedRoot === canonicalRoot;
}

/**
 * Resolves a request-bound workspace root. Ordinary roots retain the Files surface's established
 * project/arbitrary-folder rules. A path inside Keiko's private managed-task-workspace root is
 * admitted only when a live launcher-paired app session is present and the persisted workspace
 * identity, derived path, ownership containment, and on-disk presence all agree.
 */
export async function resolveRequestRoot(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  rootInput: string | null,
  options: ResolveRequestRootOptions = {},
): Promise<ResolvedProjectRoot> {
  const deferManagedAuthority = options.managedRootAuthority === "defer-to-caller";
  const managedRootInput = requestedManagedRoot(deps, rootInput);
  if (managedRootInput === undefined || deferManagedAuthority) {
    return resolveRoot(deps.store, rootInput, deps.redactor, ctx.correlationId);
  }
  if (!hasManagedRootReadAuthority(deps, ctx)) {
    recordManagedRootRequestDenial("managed-root-session-authority-missing", {
      correlationId: ctx.correlationId,
    });
    throw new FilesError(403, "DENIED", DENIED_MESSAGE);
  }
  // A root that names the managed root ITSELF, or any path under it that no workspace record
  // claims, is refused here — the resolver records its own classified denial for that.
  const access = resolveManagedWorkspaceRootAccess(deps, managedRootInput, {
    correlationId: ctx.correlationId,
  });
  if (access === undefined || !delegationAdmitsRoot(ctx, access.canonicalRoot)) {
    throw new FilesError(403, "DENIED", DENIED_MESSAGE);
  }
  assertMetadataSafe(managedRootInput, deps.redactor);
  assertMetadataSafe(access.canonicalRoot, deps.redactor);
  return { root: managedRootInput, realRoot: access.canonicalRoot, access };
}

/**
 * Binds request/session admission to an operation-scoped authority resolver. Production reaches
 * the central resolver composed in deps.ts; the fallback keeps isolated route tests on the same
 * owning access functions. Every invocation verifies the exact admitted kind and canonical root.
 */
export function requestRootAccessResolver(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  expected: ResolvedProjectRoot,
): () => WorkspaceRootAccess | undefined {
  return (): WorkspaceRootAccess | undefined => {
    try {
      if (
        expected.access.kind === "managed-task" &&
        (!hasManagedRootReadAuthority(deps, ctx) ||
          !delegationAdmitsRoot(ctx, expected.access.canonicalRoot))
      ) {
        return undefined;
      }
      // This surface answers every refusal the same way (no access), so the resolver's
      // denied-vs-unresolved decision is collapsed here, explicitly, at the consumer (#3347). The
      // fallback still runs only when NO central resolver is composed: a composed resolver that
      // refuses returns a non-nullish outcome, and fallbackRequestRootAccess refuses on its own.
      const resolved =
        workspaceRootAccessOrUndefined(
          deps.workspaceRootAccessResolver?.(expected.access.canonicalRoot),
        ) ?? fallbackRequestRootAccess(deps, expected, ctx.correlationId);
      return resolved?.kind === expected.access.kind &&
        resolved.canonicalRoot === expected.access.canonicalRoot
        ? resolved
        : undefined;
    } catch {
      return undefined;
    }
  };
}

function fallbackRequestRootAccess(
  deps: UiHandlerDeps,
  expected: ResolvedProjectRoot,
  correlationId: string | undefined,
): WorkspaceRootAccess | undefined {
  if (deps.workspaceRootAccessResolver !== undefined) return undefined;
  return expected.access.kind === "managed-task"
    ? resolveManagedWorkspaceRootAccess(deps, expected.access.canonicalRoot, { correlationId })
    : expected.access;
}

function filesErrorResult(error: FilesError): RouteResult {
  return { status: error.status, body: errorBody(error.code, error.message) };
}

export async function runFilesHandler(
  work: () => Promise<RouteResult> | RouteResult,
): Promise<RouteResult> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof FilesError) return filesErrorResult(error);
    throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRouteResult(value: unknown): value is RouteResult {
  return isRecord(value) && typeof value.status === "number" && "body" in value;
}

async function resolveDirectory(candidate: string): Promise<string> {
  let resolved: string;
  try {
    resolved = await realpath(candidate);
  } catch {
    throw new FilesError(400, "INVALID_DIRECTORY", "The directory does not exist.");
  }
  const info = await stat(resolved);
  if (!info.isDirectory()) {
    throw new FilesError(400, "INVALID_DIRECTORY", "The selected path must be a directory.");
  }
  return resolved;
}

function projectFor(store: UiStore, projectId: string): Project | undefined {
  return store.listProjects().find((project) => project.path === projectId);
}

function rootPathIsDenied(rootPath: string, correlationId?: string): Promise<boolean> {
  return pathDeniedAsyncRecorded(rootPath, correlationId);
}

function assertMetadataSafe(value: string, redactor: FilesMetadataRedactor): void {
  const redacted = redactor(value);
  if (typeof redacted === "string" && redacted !== value) {
    throw new FilesError(403, "DENIED", DENIED_MESSAGE);
  }
}

// Exported so callers outside this module (e.g. the native-file-dialog route, which mirrors
// `resolveArbitraryRoot`'s chain for FILE targets) reuse the exact same "no-op redaction = safe"
// invariant instead of re-deriving it.
export function metadataIsSafe(value: string, redactor: FilesMetadataRedactor): boolean {
  const redacted = redactor(value);
  return typeof redacted !== "string" || redacted === value;
}

async function resolveRegisteredRoot(
  project: Project,
  redactor: FilesMetadataRedactor,
  correlationId?: string,
): Promise<ResolvedProjectRoot> {
  assertMetadataSafe(project.path, redactor);
  if (await rootPathIsDenied(project.path, correlationId)) {
    throw new FilesError(403, "DENIED", DENIED_MESSAGE);
  }
  const realRoot = await resolveDirectory(project.path);
  assertMetadataSafe(realRoot, redactor);
  if (await rootPathIsDenied(realRoot, correlationId)) {
    throw new FilesError(403, "DENIED", DENIED_MESSAGE);
  }
  return {
    root: project.path,
    realRoot,
    access: createOrdinaryWorkspaceRootAccess(realRoot),
  };
}

// Epic #532 — Keiko is a workspace for EVERYONE, not only devs: a Files window may browse ANY folder
// on the machine, not just a registered project. An arbitrary input becomes its own root, gated by
// the SAME realpath + FULL-PATH deny-list the grounded connect path enforces (deny matches on every
// segment, so a root inside `.ssh`/`.aws`/credential dirs is rejected even when its basename is
// innocuous). Browse and connect therefore accept the identical set of roots. The deny check runs
// once on the raw input and again on the realpath, so a symlink whose target lands in a denied
// location is caught after resolution.
async function resolveArbitraryRoot(
  rootInput: string,
  redactor: FilesMetadataRedactor,
  correlationId?: string,
): Promise<ResolvedProjectRoot> {
  if (!isAbsolute(rootInput)) {
    throw new FilesError(400, "BAD_ROOT", "The root must be an absolute directory path.");
  }
  assertMetadataSafe(rootInput, redactor);
  if (await rootPathIsDenied(rootInput, correlationId)) {
    throw new FilesError(403, "DENIED", DENIED_MESSAGE);
  }
  const realRoot = await resolveDirectory(rootInput);
  assertMetadataSafe(realRoot, redactor);
  if (await rootPathIsDenied(realRoot, correlationId)) {
    throw new FilesError(403, "DENIED", DENIED_MESSAGE);
  }
  return { root: rootInput, realRoot, access: createOrdinaryWorkspaceRootAccess(realRoot) };
}

export async function resolveRoot(
  store: UiStore,
  rootInput: string | null,
  redactor: FilesMetadataRedactor,
  correlationId: string | undefined,
): Promise<ResolvedProjectRoot> {
  if (rootInput === null || rootInput.trim().length === 0) {
    throw new FilesError(400, "BAD_REQUEST", "The root query parameter is required.");
  }
  const project = projectFor(store, rootInput);
  return project === undefined
    ? resolveArbitraryRoot(rootInput.trim(), redactor, correlationId)
    : resolveRegisteredRoot(project, redactor, correlationId);
}

export function normalizeRelativePath(pathInput: unknown): string {
  if (pathInput === null) return "";
  if (typeof pathInput !== "string") {
    throw new FilesError(400, "BAD_PATH", "The path must be a string or null.");
  }
  const raw = pathInput;
  if (raw.includes("\0") || isAbsolute(raw)) {
    throw new FilesError(400, "BAD_PATH", "The path must be relative to the selected root.");
  }
  const normalized = pathPosix.normalize(raw.replaceAll("\\", "/"));
  if (normalized === ".") return "";
  if (normalized === ".." || normalized.startsWith("../")) {
    throw new FilesError(400, "PATH_ESCAPE", "The requested path is outside the selected root.");
  }
  return normalized;
}

function nativePath(root: string, relativePath: string): string {
  if (relativePath.length === 0) return root;
  return resolve(root, ...relativePath.split("/").filter((part) => part.length > 0));
}

// Platform-correct path identity (case/NFC on darwin+win32) lives in the shared git core.
const isContained = containsPath;

function rootRelativePosixPath(root: string, target: string): string {
  const rel = relative(root, target);
  return rel.replaceAll("\\", "/");
}

function sameNativePath(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function sameFileIdentity(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function stalePathError(): FilesError {
  return new FilesError(409, "STALE_PATH", "The file changed before the operation could complete.");
}

// The three things every guard needs to re-prove an admission, structurally satisfied by both
// ResolvedTarget (an existing entry) and ResolvedCreationTarget's parent (a destination directory).
interface AdmittedPath {
  readonly realRoot: string;
  readonly path: string;
  readonly fs: WorkspaceFs;
}

// #3347 owner P1. `isContained(realRoot, path)` is a STRING comparison over a pathname that has not
// moved, so it keeps answering "contained" after the root it names has been replaced by a symlink
// pointing outside -- every filesystem call on that pathname then lands out of the workspace while
// the check that is supposed to notice reports nothing. Containment only means something when the
// pathname is re-canonicalized, and it must be re-canonicalized through the ADMITTED capability,
// not a bare node:fs realpath, so the answer comes from the same authority the request was
// admitted under. Mirrors isWorkspacePathSnapshotCurrent's pathname-plus-identity shape from
// keiko-workspace; it is not a second containment model.
function assertAdmittedPathCurrent(admitted: AdmittedPath, escapeMessage: string): void {
  let canonical: string;
  try {
    canonical = admitted.fs.realPath(admitted.path);
  } catch {
    throw stalePathError();
  }
  if (!sameNativePath(canonical, admitted.path) || !isContained(admitted.realRoot, canonical)) {
    throw new FilesError(403, "PATH_ESCAPE", escapeMessage);
  }
  const relativeCanonical = rootRelativePosixPath(admitted.realRoot, canonical);
  if (relativeCanonical.length > 0 && pathIsDenied(relativeCanonical)) {
    throw new FilesError(403, "DENIED", DENIED_MESSAGE);
  }
}

// Re-proves an admitted ENTRY: the object sitting at the pathname is still the one admission bound
// to, and the pathname still canonicalizes to itself inside the root. Device+inode and the entry
// kind only -- deliberately NOT ResolvedTarget.identity's full snapshot, which readFileBytes owns:
// a mutation must still reject a replaced inode, but a file legitimately edited in place between
// the browse and the delete is still the same file and must still be deletable.
//
// Order matters. The identity/symlink question is asked FIRST so an entry replaced in place by a
// link keeps reporting the 409 STALE_PATH it always has; the canonical-pathname question is what
// catches the case identity alone cannot see, where the replacement happened ABOVE the entry (a
// swapped root or parent) and the identity re-read therefore observes the substitute on both sides.
function assertAdmittedIdentityCurrent(target: ResolvedTarget): void {
  let current: WorkspaceStat;
  try {
    current = target.fs.stat(target.path);
  } catch {
    throw stalePathError();
  }
  if (
    current.isSymbolicLink ||
    current.isDirectory !== target.identity.isDirectory ||
    target.identity.fileIdentity === undefined ||
    current.fileIdentity !== target.identity.fileIdentity
  ) {
    throw stalePathError();
  }
  assertAdmittedPathCurrent(target, "The requested path is outside the selected root.");
}

// A root resolved here has no request behind it: every route handler resolves its root through
// `resolveRequestRoot` and passes it on, so this fallback only serves a programmatic caller that
// supplied none. Its denial line therefore carries the sanctioned UNKNOWN_CORRELATION_ID.
function resolveUnscopedRoot(
  store: UiStore,
  rootInput: string | null,
  redactor: FilesMetadataRedactor,
): Promise<ResolvedProjectRoot> {
  return resolveRoot(store, rootInput, redactor, UNKNOWN_CORRELATION_ID);
}

async function resolveInsideRoot(
  store: UiStore,
  rootInput: string | null,
  pathInput: string | null,
  redactor: FilesMetadataRedactor,
  resolvedRoot?: ResolvedProjectRoot,
): Promise<ResolvedTarget> {
  const root = resolvedRoot ?? (await resolveUnscopedRoot(store, rootInput, redactor));
  const relativePath = normalizeRelativePath(pathInput);
  assertMetadataSafe(relativePath, redactor);
  // Deny check runs BEFORE realpath so existence of a denied path is not
  // observable via the 403/404 status-code difference. A non-existent denied
  // path returns 403, identical to an existing denied path.
  if (pathIsDenied(relativePath)) {
    throw new FilesError(403, "DENIED", DENIED_MESSAGE);
  }
  const candidate = nativePath(root.realRoot, relativePath);
  let target: string;
  try {
    // ADR-0005 D2 / #3347: admission for this specific candidate goes through the owner-supplied
    // access.fs, the same unforgeable capability every other IO call in this function now uses --
    // not a bare Node realpath -- so the whole request, not just the content read, is bound to it.
    target = root.access.fs.realPath(candidate);
  } catch {
    throw new FilesError(404, "NOT_FOUND", "The requested path was not found.");
  }
  if (!isContained(root.realRoot, target)) {
    throw new FilesError(403, "PATH_ESCAPE", "The requested path is outside the selected root.");
  }
  const targetRelativePath = rootRelativePosixPath(root.realRoot, target);
  assertMetadataSafe(targetRelativePath, redactor);
  if (pathIsDenied(targetRelativePath)) {
    throw new FilesError(403, "DENIED", DENIED_MESSAGE);
  }
  // candidate's own lstat (pre-realpath, may itself be a symlink) drives the UI-facing `symlink`
  // indicator; target's lstat (post-realpath, the file identity content reads bind to) drives
  // `identity`. Collapsing these into one call would either always report symlink:false (lstat on
  // an already-resolved path never sees a link) or bind identity to the unresolved alias.
  const linkStat = root.access.fs.stat(candidate);
  const identity = root.access.fs.stat(target);
  const targetStats = await stat(target);
  const resolved: ResolvedTarget = {
    root: root.root,
    realRoot: root.realRoot,
    relativePath,
    path: target,
    stats: targetStats,
    symlink: linkStat.isSymbolicLink,
    fs: root.access.fs,
    identity,
  };
  // #3347 owner P1: `stats` above is the one node:fs call left in this function, and until this
  // re-proof it was unbound -- a root swapped to a symlink between realPath() and it produced a
  // ResolvedTarget whose `stats` (and `identity`) described a file OUTSIDE the workspace, self
  // consistently, so every later guard that compares them agreed and the mutation went through.
  // Re-canonicalizing through the admitted capability here is what makes the returned snapshot
  // provably about the admitted path.
  assertAdmittedIdentityCurrent(resolved);
  return resolved;
}

function extensionOf(name: string): string | null {
  const lower = name.toLowerCase();
  if (lower === "dockerfile") return "dockerfile";
  if (lower === ".env" || lower.startsWith(".env.")) return "env";
  const ext = extname(lower).replace(/^\./u, "");
  return ext.length > 0 ? ext : null;
}

// Metadata a stat'd (non-directory-dirent) entry always carries -- the common fields both the
// "file" and "symlink" FilesTreeEntry variants share, still missing only the discriminant `kind`
// and the containment-derived `readable`. No `symlink` field: PR #3289 review (comment
// 3865167775) removed it from the wire type entirely -- `kind` alone is the discriminant now, so
// there is nothing left for a local `symlink` boolean to contradict.
interface FilesTreeEntryMetadata {
  readonly name: string;
  readonly path: string;
  readonly sizeBytes: number;
  readonly modifiedAt: number;
  readonly extension: string | null;
}

function metadataFreeDirectoryEntry(
  meta: Pick<FilesTreeEntryMetadata, "name" | "path" | "extension">,
  readable: boolean,
): FilesTreeEntry {
  // KEIKO-0633: a real directory deliberately does NOT carry sizeBytes/modifiedAt on the wire --
  // the readdir walk skips per-entry stat to avoid one syscall per directory, and emitting a `0`
  // sentinel would masquerade as a real measurement to any downstream consumer. The discriminated
  // union (#2906 review, comment 3863185718) now enforces this at the type level too: this is the
  // ONLY shape a "directory"-kind entry may take.
  return {
    name: meta.name,
    path: meta.path,
    kind: "directory",
    extension: meta.extension,
    readable,
  };
}

// Sonar S3358: nested-ternary avoidance for the target-kind classification below.
function classifySymlinkTargetKind(targetStats: {
  readonly isDirectory: () => boolean;
  readonly isFile: () => boolean;
}): FilesSymlinkTargetKind {
  if (targetStats.isDirectory()) return "directory";
  if (targetStats.isFile()) return "file";
  return "unknown";
}

// #2906 review (comment 3863185718) / PR #3289 review (comment 3865167775): a symlink whose target
// is a directory used to be reported as `kind: "directory"` WITH the symlink's own lstat metadata
// attached, contradicting the "a directory entry is metadata-free" invariant
// metadataFreeDirectoryEntry encodes above. A symlink whose target is a FILE had the mirror-image
// bug: it collapsed to `kind: "file"` while STILL carrying `symlinkTargetKind: "file"`, a field the
// type now declares only on the "symlink" variant. Both are `kind: "symlink"` uniformly -- never
// collapsed into whatever the target happens to be -- with `symlinkTargetKind` naming what the walk
// resolved the target to, so a consumer that wants target-aware treatment can opt in explicitly
// instead of the server silently asserting it.
// KEIKO-0873 follow-up (#3348 audit, P3): an unreadable symlink must disclose neither its target's
// KIND nor its target-path LENGTH. On POSIX, `lstat().size` for a symbolic link is the exact byte
// length of the target path string, so spreading the link's own lstat metadata left a weaker but
// real enumeration oracle over precisely the paths the workspace boundary hides entirely -- it
// distinguishes a link to `/etc/passwd` (11) from one to a long secrets path (58). The redactor
// never caught it because it only runs over string paths (assertMetadataSafe).
//
// The wire type requires `sizeBytes`/`modifiedAt` on the "symlink" variant (unlike "directory",
// where both are `?: undefined`), so they are ZEROED rather than omitted. That is a deliberate
// trade: a `0` sentinel is less honest than an absent field, but changing the shared wire variant
// would ripple into every consumer, and a uniform zeroed shape makes every unreadable symlink
// one-decision-proof -- no caller can tell two hidden targets apart by any field.
function unreadableSymlinkEntry(meta: FilesTreeEntryMetadata): FilesTreeEntry {
  return {
    name: meta.name,
    path: meta.path,
    kind: "symlink",
    sizeBytes: 0,
    modifiedAt: 0,
    extension: meta.extension,
    readable: false,
    symlinkTargetKind: "unknown",
  };
}

async function classifySymlinkEntry(
  root: string,
  entryPath: string,
  meta: FilesTreeEntryMetadata,
): Promise<FilesTreeEntry> {
  try {
    const target = await realpath(entryPath);
    const targetStats = await stat(target);
    const contained = isContained(root, target);
    const denied = contained && pathIsDenied(rootRelativePosixPath(root, target));
    // KEIKO-0873 (#3331, hardened in final review): an unreadable target's real kind (file vs
    // directory) must never be disclosed -- it is a one-bit filesystem-enumeration oracle for
    // paths the workspace boundary is otherwise supposed to hide entirely, whether the target is
    // out-of-root or an in-root but deny-listed path (e.g. a symlink aliasing .env or .git/HEAD).
    // Gate on `readable`, not just `contained`, so both cases collapse the same way.
    if (!contained || denied) return unreadableSymlinkEntry(meta);
    return {
      ...meta,
      kind: "symlink",
      symlinkTargetKind: classifySymlinkTargetKind(targetStats),
      readable: true,
    };
  } catch {
    return unreadableSymlinkEntry(meta);
  }
}

async function classifyEntry(
  root: string,
  parentRelativePath: string,
  parentNativePath: string,
  entry: Dirent,
  redactor: FilesMetadataRedactor,
): Promise<FilesTreeEntry> {
  const childRelativePath =
    parentRelativePath.length === 0 ? entry.name : `${parentRelativePath}/${entry.name}`;
  assertMetadataSafe(childRelativePath, redactor);
  const entryPath = join(parentNativePath, entry.name);
  if (entry.isDirectory() && !entry.isSymbolicLink()) {
    return metadataFreeDirectoryEntry(
      { name: entry.name, path: childRelativePath, extension: extensionOf(entry.name) },
      !pathIsDenied(childRelativePath),
    );
  }
  if (pathIsDenied(childRelativePath)) {
    return metadataFreeDirectoryEntry(
      { name: entry.name, path: childRelativePath, extension: extensionOf(entry.name) },
      false,
    );
  }
  const linkStats = await lstat(entryPath);
  const meta: FilesTreeEntryMetadata = {
    name: entry.name,
    path: childRelativePath,
    sizeBytes: linkStats.size,
    modifiedAt: linkStats.mtimeMs,
    extension: extensionOf(entry.name),
  };
  if (linkStats.isSymbolicLink()) return classifySymlinkEntry(root, entryPath, meta);
  if (linkStats.isDirectory()) {
    // TOCTOU fallback: the dirent's own type (read at readdir time) disagreed with this FRESH
    // lstat (rare -- e.g. the entry was replaced between the readdir call and here). A real
    // directory stays metadata-free regardless of which check noticed it was one.
    return metadataFreeDirectoryEntry(meta, true);
  }
  return { ...meta, kind: "file", readable: true };
}

function entryRank(entry: FilesTreeEntry): number {
  if (entry.kind === "directory") return 0;
  if (entry.kind === "file") return 1;
  return 2;
}

function childRelative(parentRelativePath: string, name: string): string {
  return parentRelativePath.length === 0 ? name : `${parentRelativePath}/${name}`;
}

const PRESENTABLE_EXCLUDED_DIRECTORIES = new Set([
  "node_modules",
  ".keiko",
  ".codex",
  ".claude",
  ".playwright-mcp",
  ".idea",
  ".cache",
  ".next",
  ".turbo",
  ".git",
]);

function isPresentableExcludedDirectory(entry: Dirent): boolean {
  return entry.isDirectory() && PRESENTABLE_EXCLUDED_DIRECTORIES.has(entry.name.toLowerCase());
}

function skipEntry(rel: string, entry: Dirent): boolean {
  return pathIsDenied(rel) && !isPresentableExcludedDirectory(entry);
}

async function mapInBatches<T, R>(
  values: readonly T[],
  batchSize: number,
  mapper: (value: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (let offset = 0; offset < values.length; offset += batchSize) {
    const batch = values.slice(offset, offset + batchSize);
    results.push(...(await Promise.all(batch.map(mapper)))); // NOSONAR typescript:S9382 -- batches run one after another to cap concurrent filesystem work
  }
  return results;
}

async function listTreeEntries(
  root: string,
  relativePath: string,
  pathValue: string,
  redactor: FilesMetadataRedactor,
): Promise<{
  readonly entries: readonly FilesTreeEntry[];
  readonly truncated: boolean;
}> {
  const dirents: Dirent[] = [];
  const dir = await opendir(pathValue);
  let truncated = false;
  try {
    for await (const entry of dir) {
      // Deny filtering happens BEFORE the truncation counter so a directory packed with denied
      // entries (e.g. node_modules/**) cannot exhaust the 1000-entry budget and hide real files
      // behind `truncated: true`. Known non-secret runtime directories remain name-only,
      // unavailable rows; their children still fail the same deny boundary.
      // .gitignore is intentionally not a Files visibility filter:
      // safe dotfiles and generated files must remain visible and connectable.
      const rel = childRelative(relativePath, entry.name);
      if (!metadataIsSafe(rel, redactor)) continue;
      if (skipEntry(rel, entry)) continue;
      if (dirents.length >= MAX_DIRECTORY_ENTRIES) {
        truncated = true;
        break;
      }
      dirents.push(entry);
    }
  } finally {
    await dir.close().catch(() => undefined);
  }
  const entries = await mapInBatches(dirents, TREE_CLASSIFY_CONCURRENCY, (entry) =>
    classifyEntry(root, relativePath, pathValue, entry, redactor),
  );
  entries.sort((a, b) => entryRank(a) - entryRank(b) || a.name.localeCompare(b.name));
  return { entries, truncated };
}

export async function readFilesTree(
  store: UiStore,
  rootInput: string | null,
  pathInput: string | null,
  redactor: FilesMetadataRedactor = staticFilesMetadataRedactor,
  resolvedRoot?: ResolvedProjectRoot,
): Promise<FilesTreeResponse> {
  const target = await resolveInsideRoot(store, rootInput, pathInput, redactor, resolvedRoot);
  if (!target.stats.isDirectory()) {
    throw new FilesError(400, "NOT_DIRECTORY", "The requested path is not a directory.");
  }
  const listed = await listTreeEntries(target.realRoot, target.relativePath, target.path, redactor);
  return {
    root: target.realRoot,
    path: target.relativePath,
    entries: listed.entries,
    truncated: listed.truncated,
  };
}

function parseSearchLimit(rawLimit: string | null): number {
  if (rawLimit === null || rawLimit.trim().length === 0) return DEFAULT_FILE_SEARCH_LIMIT;
  const parsed = Number(rawLimit);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new FilesError(400, "BAD_LIMIT", "The search limit must be a positive integer.");
  }
  return Math.min(parsed, MAX_FILE_SEARCH_LIMIT);
}

function normalizeSearchQuery(queryInput: string | null): string {
  const query = (queryInput ?? "").trim().replace(/\s+/gu, " ");
  if (query.includes("\0")) {
    throw new FilesError(400, "BAD_QUERY", "The search query contains an invalid character.");
  }
  if (query.length > MAX_FILE_SEARCH_QUERY_CHARS) {
    throw new FilesError(
      400,
      "BAD_QUERY",
      `The search query must be at most ${String(MAX_FILE_SEARCH_QUERY_CHARS)} characters.`,
    );
  }
  return query;
}

function searchTokens(query: string): readonly string[] {
  return query
    .toLocaleLowerCase()
    .split(/\s+/u)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
}

function matchesSearch(relativePath: string, tokens: readonly string[]): boolean {
  const lowerPath = relativePath.toLocaleLowerCase();
  return tokens.every((token) => lowerPath.includes(token));
}

function fileSearchScore(relativePath: string, query: string): number {
  const lowerPath = relativePath.toLocaleLowerCase();
  const lowerName = basename(relativePath).toLocaleLowerCase();
  const lowerQuery = query.toLocaleLowerCase();
  if (lowerName === lowerQuery) return 0;
  if (lowerName.startsWith(lowerQuery)) return 100 + relativePath.length;
  if (lowerPath === lowerQuery) return 200 + relativePath.length;
  if (lowerPath.startsWith(lowerQuery)) return 300 + relativePath.length;
  const nameIndex = lowerName.indexOf(lowerQuery);
  if (nameIndex >= 0) return 400 + nameIndex + relativePath.length;
  const pathIndex = lowerPath.indexOf(lowerQuery);
  if (pathIndex >= 0) return 600 + pathIndex + relativePath.length;
  return 1_000 + relativePath.length;
}

const GENERATED_FILE_SEARCH_SEGMENTS = new Set([
  ".next",
  ".turbo",
  "build",
  "coverage",
  "dist",
  "out",
  "storybook-static",
  "storybookstatic",
  "target",
]);

const SOURCE_FILE_SEARCH_SEGMENTS = new Set([
  "__tests__",
  "app",
  "components",
  "lib",
  "packages",
  "scripts",
  "src",
  "test",
  "tests",
]);

const SOURCE_FILE_SEARCH_EXTENSIONS = new Set([
  "astro",
  "c",
  "cc",
  "cjs",
  "cpp",
  "cs",
  "css",
  "go",
  "h",
  "hpp",
  "html",
  "java",
  "js",
  "jsx",
  "kt",
  "kts",
  "mjs",
  "mts",
  "php",
  "py",
  "rb",
  "rs",
  "scala",
  "scss",
  "sh",
  "svelte",
  "swift",
  "ts",
  "tsx",
  "vue",
]);

const TEST_FILE_SEARCH_SEGMENTS = new Set(["__tests__", "__test__", "spec", "test", "tests"]);

const DOCS_FILE_SEARCH_SEGMENTS = new Set(["doc", "docs", "documentation"]);

const DOCS_FILE_SEARCH_EXTENSIONS = new Set(["adoc", "md", "mdx", "rst", "txt"]);

const CONFIG_FILE_SEARCH_NAMES = new Set([
  ".babelrc",
  ".editorconfig",
  ".env.example",
  ".eslintrc",
  ".gitattributes",
  ".gitignore",
  ".npmrc",
  ".prettierrc",
  "dockerfile",
  "package.json",
  "tsconfig.json",
  "vite.config.ts",
  "vitest.config.ts",
]);

const CONFIG_FILE_SEARCH_EXTENSIONS = new Set([
  "config",
  "conf",
  "ini",
  "json",
  "jsonc",
  "lock",
  "toml",
  "yaml",
  "yml",
]);

const ASSET_FILE_SEARCH_EXTENSIONS = new Set([
  "avif",
  "gif",
  "ico",
  "jpeg",
  "jpg",
  "map",
  "png",
  "svg",
  "webp",
  "woff",
  "woff2",
]);

interface FileSearchPathParts {
  readonly lowerSegments: readonly string[];
  readonly lowerName: string;
  readonly extension: string;
}

function fileSearchPathParts(relativePath: string): FileSearchPathParts {
  const normalized = relativePath.replaceAll("\\", "/");
  const lowerSegments = normalized
    .toLocaleLowerCase()
    .split("/")
    .filter((segment) => segment.length > 0);
  const lowerName = basename(normalized).toLocaleLowerCase();
  const extension = extensionOf(lowerName)?.toLocaleLowerCase() ?? "";
  return { lowerSegments, lowerName, extension };
}

function fileSearchQualityScore(relativePath: string): number {
  const normalized = relativePath.replaceAll("\\", "/");
  const lowerSegments = normalized
    .toLocaleLowerCase()
    .split("/")
    .filter((segment) => segment.length > 0);
  const extension = extensionOf(basename(normalized))?.toLocaleLowerCase() ?? "";
  let score = 0;

  if (lowerSegments.some((segment) => GENERATED_FILE_SEARCH_SEGMENTS.has(segment))) {
    score += 20_000;
  }
  if (lowerSegments.includes("assets") && /\b[a-f0-9]{7,}\b/u.test(basename(normalized))) {
    score += 2_000;
  }
  if (lowerSegments.some((segment) => SOURCE_FILE_SEARCH_SEGMENTS.has(segment))) {
    score -= 250;
  }
  if (SOURCE_FILE_SEARCH_EXTENSIONS.has(extension)) {
    score -= 100;
  }
  if (lowerSegments.includes("src")) {
    score -= 200;
  }
  return score;
}

function fileSearchPathHasSegment(
  parts: FileSearchPathParts,
  segments: ReadonlySet<string>,
): boolean {
  return parts.lowerSegments.some((segment) => segments.has(segment));
}

function fileSearchPathIsGenerated(parts: FileSearchPathParts): boolean {
  return fileSearchPathHasSegment(parts, GENERATED_FILE_SEARCH_SEGMENTS);
}

function fileSearchPathIsAsset(parts: FileSearchPathParts): boolean {
  return (
    parts.lowerSegments.includes("assets") || ASSET_FILE_SEARCH_EXTENSIONS.has(parts.extension)
  );
}

function fileSearchPathIsTest(parts: FileSearchPathParts): boolean {
  return (
    fileSearchPathHasSegment(parts, TEST_FILE_SEARCH_SEGMENTS) ||
    /\.(?:spec|test)\.[^.]+$/u.test(parts.lowerName)
  );
}

function fileSearchPathIsDocs(parts: FileSearchPathParts): boolean {
  return (
    fileSearchPathHasSegment(parts, DOCS_FILE_SEARCH_SEGMENTS) ||
    DOCS_FILE_SEARCH_EXTENSIONS.has(parts.extension)
  );
}

function fileSearchPathIsConfig(parts: FileSearchPathParts): boolean {
  return (
    CONFIG_FILE_SEARCH_NAMES.has(parts.lowerName) ||
    CONFIG_FILE_SEARCH_EXTENSIONS.has(parts.extension)
  );
}

function fileSearchPathIsSource(parts: FileSearchPathParts): boolean {
  return (
    fileSearchPathHasSegment(parts, SOURCE_FILE_SEARCH_SEGMENTS) ||
    SOURCE_FILE_SEARCH_EXTENSIONS.has(parts.extension)
  );
}

const FILE_SEARCH_ROLE_MATCHERS: readonly [
  FilesSearchFileRole,
  (parts: FileSearchPathParts) => boolean,
][] = [
  ["generated", fileSearchPathIsGenerated],
  ["asset", fileSearchPathIsAsset],
  ["test", fileSearchPathIsTest],
  ["docs", fileSearchPathIsDocs],
  ["config", fileSearchPathIsConfig],
  ["source", fileSearchPathIsSource],
];

function fileSearchRole(relativePath: string): FilesSearchFileRole {
  const parts = fileSearchPathParts(relativePath);
  return FILE_SEARCH_ROLE_MATCHERS.find(([_role, matches]) => matches(parts))?.[0] ?? "other";
}

function fileSearchMatchQuality(relativePath: string, query: string): FilesSearchMatchQuality {
  const lowerPath = relativePath.toLocaleLowerCase();
  const lowerName = basename(relativePath).toLocaleLowerCase();
  const lowerQuery = query.toLocaleLowerCase();
  const nameStem = lowerName.replace(/\.[^.]+$/u, "");

  if (lowerName === lowerQuery || lowerPath === lowerQuery || nameStem === lowerQuery) {
    return "exact";
  }
  if (lowerName.startsWith(lowerQuery) || lowerName.includes(lowerQuery)) {
    return "strong";
  }
  if (lowerPath.startsWith(lowerQuery) || lowerPath.includes(lowerQuery)) {
    return "path";
  }
  return "weak";
}

function directoryOf(relativePath: string): string {
  const dir = pathPosix.dirname(relativePath);
  return dir === "." ? "" : dir;
}

interface FileSearchCandidate {
  readonly score: number;
  readonly result: FilesSearchResult;
}

interface FileSearchStackEntry {
  readonly path: string;
  readonly relativePath: string;
}

interface FileSearchState {
  candidates: FileSearchCandidate[];
  stack: FileSearchStackEntry[];
  gitRootCache: Map<string, string | null>;
  scannedFileCount: number;
  scanTruncated: boolean;
  unavailableEntryCount: number;
  vanishedEntryCount: number;
  systemEntryPrunedCount: number;
}

// A locked, protected or vanished entry is skipped and counted (#4434, #4435). Every other failure
// (descriptor exhaustion, link loops, an unreadable selected root) still fails the search.
function skipUnavailableFileSearchEntry(state: FileSearchState, error: unknown): void {
  const availability = workspaceEntryAvailabilityFailure(error);
  if (availability === undefined) throw error;
  if (availability === "vanished") state.vanishedEntryCount += 1;
  else state.unavailableEntryCount += 1;
}

interface FileSearchResolvedPath {
  readonly root: string;
  readonly relativePath: string;
  readonly rootKind: FilesSearchRootKind;
}

function entryVisibleToFileSearch(
  relativePath: string,
  entry: Dirent,
  redactor: FilesMetadataRedactor,
): boolean {
  return (
    metadataIsSafe(relativePath, redactor) && !pathIsDenied(relativePath) && !entry.isSymbolicLink()
  );
}

async function hasGitMarker(directory: string): Promise<boolean> {
  try {
    await lstat(join(directory, ".git"));
    return true;
  } catch {
    return false;
  }
}

function settleNearestGitRoot(
  visited: readonly string[],
  cache: Map<string, string | null>,
  result: string | null,
): string | null {
  for (const directory of visited) cache.set(directory, result);
  return result;
}

async function nearestGitRoot(
  startDirectory: string,
  cache: Map<string, string | null>,
): Promise<string | null> {
  let current = resolve(startDirectory);
  const visited: string[] = [];
  for (;;) {
    const cached = cache.get(current);
    if (cached !== undefined) return settleNearestGitRoot(visited, cache, cached);
    visited.push(current);
    if (await hasGitMarker(current)) return settleNearestGitRoot(visited, cache, current);
    const parent = dirname(current);
    if (parent === current) return settleNearestGitRoot(visited, cache, null);
    current = parent;
  }
}

// A denied nested Git root is left out of the file-search results: an ordinary eligibility
// exclusion, not a refusal of the request, so it is deliberately not recorded on the denial line.
async function canExposeFileSearchGitRoot(
  selectedRoot: ResolvedProjectRoot,
  gitRoot: string,
  redactor: FilesMetadataRedactor,
): Promise<boolean> {
  return (
    gitRoot !== selectedRoot.realRoot &&
    isContained(selectedRoot.realRoot, gitRoot) &&
    !(await pathIsDeniedAsync(gitRoot)) &&
    metadataIsSafe(gitRoot, redactor)
  );
}

function canExposeFileSearchRelativePath(
  relativePath: string,
  redactor: FilesMetadataRedactor,
): boolean {
  return (
    relativePath.length > 0 &&
    !relativePath.startsWith("../") &&
    !pathPosix.isAbsolute(relativePath) &&
    !pathIsDenied(relativePath) &&
    metadataIsSafe(relativePath, redactor)
  );
}

async function resolveFileSearchResultPath(args: {
  readonly root: ResolvedProjectRoot;
  readonly relativePath: string;
  readonly nativePath: string;
  readonly redactor: FilesMetadataRedactor;
  readonly state: FileSearchState;
}): Promise<FileSearchResolvedPath> {
  const fallback: FileSearchResolvedPath = {
    root: args.root.root,
    relativePath: args.relativePath,
    rootKind: "selected-root",
  };
  const gitRoot = await nearestGitRoot(dirname(args.nativePath), args.state.gitRootCache);
  if (gitRoot === null || !(await canExposeFileSearchGitRoot(args.root, gitRoot, args.redactor))) {
    return fallback;
  }

  const rebasedPath = rootRelativePosixPath(gitRoot, args.nativePath);
  if (!canExposeFileSearchRelativePath(rebasedPath, args.redactor)) return fallback;

  return { root: gitRoot, relativePath: rebasedPath, rootKind: "nested-git-root" };
}

async function addFileSearchCandidate(args: {
  readonly root: ResolvedProjectRoot;
  readonly query: string;
  readonly relativePath: string;
  readonly nativePath: string;
  readonly entryName: string;
  readonly tokens: readonly string[];
  readonly redactor: FilesMetadataRedactor;
  readonly state: FileSearchState;
}): Promise<void> {
  if (!matchesSearch(args.relativePath, args.tokens)) return;
  let info: Stats;
  try {
    info = await lstat(args.nativePath);
  } catch (error) {
    skipUnavailableFileSearchEntry(args.state, error);
    return;
  }
  const resolvedPath = await resolveFileSearchResultPath({
    root: args.root,
    relativePath: args.relativePath,
    nativePath: args.nativePath,
    redactor: args.redactor,
    state: args.state,
  });
  args.state.candidates.push({
    score:
      fileSearchScore(resolvedPath.relativePath, args.query) +
      fileSearchQualityScore(resolvedPath.relativePath),
    result: {
      root: resolvedPath.root,
      path: resolvedPath.relativePath,
      name: args.entryName,
      directory: directoryOf(resolvedPath.relativePath),
      extension: extensionOf(args.entryName),
      sizeBytes: info.size,
      modifiedAt: info.mtimeMs,
      fileRole: fileSearchRole(resolvedPath.relativePath),
      matchQuality: fileSearchMatchQuality(resolvedPath.relativePath, args.query),
      rootKind: resolvedPath.rootKind,
    },
  });
}

interface PendingFileSearchCandidate {
  readonly root: ResolvedProjectRoot;
  readonly query: string;
  readonly relativePath: string;
  readonly nativePath: string;
  readonly entryName: string;
  readonly tokens: readonly string[];
  readonly redactor: FilesMetadataRedactor;
  readonly state: FileSearchState;
}

function collectFileSearchEntry(args: {
  readonly current: FileSearchStackEntry;
  readonly entry: Dirent;
  readonly root: ResolvedProjectRoot;
  readonly query: string;
  readonly tokens: readonly string[];
  readonly redactor: FilesMetadataRedactor;
  readonly state: FileSearchState;
}): PendingFileSearchCandidate | undefined {
  const relativePath = childRelative(args.current.relativePath, args.entry.name);
  if (!entryVisibleToFileSearch(relativePath, args.entry, args.redactor)) return undefined;
  // Operating-system entries spend the scan budget on files that are never a person's (#4437).
  const atDriveRoot = args.current.relativePath === "" && isWindowsDriveRoot(args.root.realRoot);
  if (isSystemNoiseEntry(args.entry.name, { atDriveRoot })) {
    args.state.systemEntryPrunedCount += 1;
    return undefined;
  }
  const nativePath = join(args.current.path, args.entry.name);
  if (args.entry.isDirectory()) {
    args.state.stack.push({ path: nativePath, relativePath });
    return undefined;
  }
  if (!args.entry.isFile()) return undefined;
  args.state.scannedFileCount += 1;
  if (args.state.scannedFileCount > MAX_FILE_SEARCH_SCAN) {
    args.state.scanTruncated = true;
    return undefined;
  }
  if (!matchesSearch(relativePath, args.tokens)) return undefined;
  return {
    root: args.root,
    query: args.query,
    relativePath,
    nativePath,
    entryName: args.entry.name,
    tokens: args.tokens,
    redactor: args.redactor,
    state: args.state,
  };
}

async function collectFileSearchDirectory(args: {
  readonly current: FileSearchStackEntry;
  readonly root: ResolvedProjectRoot;
  readonly query: string;
  readonly tokens: readonly string[];
  readonly redactor: FilesMetadataRedactor;
  readonly state: FileSearchState;
}): Promise<void> {
  let dir;
  try {
    dir = await opendir(args.current.path);
  } catch (error) {
    // The selected root itself must be readable; only a descendant directory may be skipped.
    if (args.current.relativePath === "") throw error;
    skipUnavailableFileSearchEntry(args.state, error);
    return;
  }
  const candidates: PendingFileSearchCandidate[] = [];
  try {
    await collectOpenedFileSearchDirectory(args, dir, candidates);
  } finally {
    await closeFileSearchDirectory(dir);
  }
  await mapInBatches(candidates, FILE_SEARCH_CANDIDATE_CONCURRENCY, addFileSearchCandidate);
}

// An entry that turns unreadable or vanishes while its directory is enumerated ends that
// directory's listing only; entries collected before it remain candidates.
async function collectOpenedFileSearchDirectory(
  args: Parameters<typeof collectFileSearchDirectory>[0],
  dir: Awaited<ReturnType<typeof opendir>>,
  candidates: PendingFileSearchCandidate[],
): Promise<void> {
  try {
    for await (const entry of dir) {
      const candidate = collectFileSearchEntry({ ...args, entry });
      if (candidate !== undefined) candidates.push(candidate);
      if (args.state.scanTruncated) break;
    }
  } catch (error) {
    if (args.current.relativePath === "") throw error;
    skipUnavailableFileSearchEntry(args.state, error);
  }
}

async function closeFileSearchDirectory(dir: Awaited<ReturnType<typeof opendir>>): Promise<void> {
  try {
    await dir.close();
  } catch (error) {
    // `for await` already closes a directory it finished; a second close reports
    // ERR_DIR_CLOSED. Any other close failure surfaces.
    if (!(error instanceof Error && "code" in error && error.code === "ERR_DIR_CLOSED"))
      throw error;
  }
}

async function collectFileSearchResults(args: {
  readonly root: ResolvedProjectRoot;
  readonly query: string;
  readonly limit: number;
  readonly redactor: FilesMetadataRedactor;
}): Promise<Omit<FilesSearchResponse, "root" | "query">> {
  const tokens = searchTokens(args.query);
  if (tokens.length === 0) {
    return { results: [], truncated: false, scannedFileCount: 0 };
  }

  const state: FileSearchState = {
    candidates: [],
    stack: [{ path: args.root.realRoot, relativePath: "" }],
    gitRootCache: new Map(),
    scannedFileCount: 0,
    scanTruncated: false,
    unavailableEntryCount: 0,
    vanishedEntryCount: 0,
    systemEntryPrunedCount: 0,
  };

  while (state.stack.length > 0) {
    const current = state.stack.pop();
    if (current === undefined) break;
    await collectFileSearchDirectory({ ...args, current, tokens, state });
    if (state.scanTruncated) break;
  }

  state.candidates.sort((a, b) => a.score - b.score || a.result.path.localeCompare(b.result.path));
  return {
    results: state.candidates.slice(0, args.limit).map((candidate) => candidate.result),
    truncated: state.scanTruncated || state.candidates.length > args.limit,
    scannedFileCount: Math.min(state.scannedFileCount, MAX_FILE_SEARCH_SCAN),
    ...(state.unavailableEntryCount > 0
      ? { unavailableEntryCount: state.unavailableEntryCount }
      : {}),
    ...(state.vanishedEntryCount > 0 ? { vanishedEntryCount: state.vanishedEntryCount } : {}),
    ...(state.systemEntryPrunedCount > 0
      ? { systemEntryPrunedCount: state.systemEntryPrunedCount }
      : {}),
  };
}

export async function searchFiles(
  store: UiStore,
  rootInput: string | null,
  queryInput: string | null,
  limitInput?: number,
  redactor: FilesMetadataRedactor = staticFilesMetadataRedactor,
  resolvedRoot?: ResolvedProjectRoot,
): Promise<FilesSearchResponse> {
  const root = resolvedRoot ?? (await resolveUnscopedRoot(store, rootInput, redactor));
  const query = normalizeSearchQuery(queryInput);
  const limit = Math.min(
    Math.max(limitInput ?? DEFAULT_FILE_SEARCH_LIMIT, 1),
    MAX_FILE_SEARCH_LIMIT,
  );
  const collected = await collectFileSearchResults({ root, query, limit, redactor });
  return {
    root: root.root,
    query,
    ...collected,
  };
}

const IMAGE_MIME: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
};

const TEXT_EXTENSIONS: ReadonlySet<string> = new Set([
  "bash",
  "c",
  "cjs",
  "css",
  "csv",
  "dockerfile",
  "env",
  "go",
  "graphql",
  "gql",
  "gradle",
  "html",
  "java",
  "js",
  "json",
  "jsx",
  "kt",
  "kts",
  "md",
  "mjs",
  "properties",
  "py",
  "rs",
  "sh",
  "sql",
  "toml",
  "ts",
  "tsx",
  "txt",
  "xml",
  "yaml",
  "yml",
]);

function mimeOf(extension: string | null): string {
  if (extension !== null && IMAGE_MIME[extension] !== undefined) return IMAGE_MIME[extension];
  if (extension === "json") return "application/json";
  if (extension === "md") return "text/markdown";
  if (extension === "html") return "text/html";
  if (extension === "css") return "text/css";
  if (isKnownTextExtension(extension)) return "text/plain";
  return "application/octet-stream";
}

function isImageExtension(extension: string | null): boolean {
  return extension !== null && IMAGE_MIME[extension] !== undefined;
}

function isKnownTextExtension(extension: string | null): boolean {
  return extension !== null && TEXT_EXTENSIONS.has(extension);
}

function decodeUtf8(buffer: Buffer, incompletePrefix = false): string | null {
  try {
    // A bounded prefix can end inside a valid sequence. A fresh streaming decoder holds only
    // that incomplete tail while still rejecting malformed bytes already present in the prefix.
    return incompletePrefix
      ? new TextDecoder("utf-8", { fatal: true }).decode(buffer, { stream: true })
      : UTF8_DECODER.decode(buffer);
  } catch {
    return null;
  }
}

function decodedTextLooksPrintable(decoded: string): boolean {
  if (decoded.length === 0) return true;
  let printable = 0;
  for (const char of decoded) {
    const code = char.codePointAt(0) ?? 0;
    if (code === 9 || code === 10 || code === 13 || code >= 32) printable += 1;
  }
  return printable / decoded.length > 0.85;
}

function isEditableUtf8File(
  extension: string | null,
  buffer: Buffer,
  scopePath: string,
  incompletePrefix = false,
): boolean {
  const decoded = decodeUtf8(buffer, incompletePrefix);
  if (decoded === null || buffer.includes(0)) return false;
  const source = decodeTextFileBytes(buffer, { scopePath, allowIncompleteTail: incompletePrefix });
  return (
    source?.encoding === "utf-8" &&
    (isKnownTextExtension(extension) || decodedTextLooksPrintable(decoded))
  );
}

async function readPrefix(
  pathValue: string,
  maxBytes: number,
): Promise<{
  readonly buffer: Buffer;
  readonly truncated: boolean;
}> {
  const file = await open(pathValue, "r");
  try {
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    const result = await file.read(buffer, 0, maxBytes + 1, 0);
    return {
      buffer: buffer.subarray(0, Math.min(result.bytesRead, maxBytes)),
      truncated: result.bytesRead > maxBytes,
    };
  } finally {
    await file.close();
  }
}

// #3347 consumer-boundary hardening. Every read of an admitted file's BYTES in this module routes
// through this helper -- the text preview, the editable-content reads, the search/classification
// prefixes and, since the #3367 owner P1 repair in readAdmittedImageBytes, the image preview route,
// which until then wrote its headers and only then opened `target.path` with a bare
// createReadStream (an import this module no longer carries).
//
// The two opens that do NOT come through here, named rather than covered by a blanket claim:
// `readPrefix` immediately above, taken when the resolved root's WorkspaceFs exposes no
// `readFileBytes` at all -- it is an ordinary unbound open(), reachable only from an in-memory fake,
// since the production `nodeWorkspaceFs` always implements the bounded reader; and the
// O_WRONLY/O_RDONLY handles in the write and directory-fsync paths, which read no file content.
//
// `identity` is the WorkspaceStat captured at ADMISSION time
// (ResolvedTarget.identity) -- not re-derived here -- so the open is bound to the exact file that
// was admitted: if a path segment was swapped anywhere between admission and this call, the opened
// descriptor's snapshot will not match `identity` and the read is rejected, even when the
// substitute happens to share the original's size and mtime (which the older stat-after-read
// comparison this module otherwise relies on cannot detect). The comparison is the FULL snapshot,
// not device+inode alone, so a legitimate in-place edit rejects the read too: callers must map a
// WorkspaceDescriptorReadError to "reload before editing" at once and must never retry it against
// the same admission-time snapshot. Hard links are allowed (not rejected): unlike the privileged
// metadata readers elsewhere in the codebase, this is an interactive human browsing a root they
// selected, so a hard-linked file the human already has plain read access to must keep working.
async function readContainedBytes(
  targetPath: string,
  fs: WorkspaceFs,
  identity: WorkspaceStat,
  maxBytes: number,
): Promise<{ readonly buffer: Buffer; readonly truncated: boolean }> {
  const boundedRead = fs.readFileBytes;
  if (boundedRead === undefined) return readPrefix(targetPath, maxBytes);
  const bytes = await boundedRead.call(fs, targetPath, maxBytes, "allow", identity);
  return {
    buffer: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    truncated: identity.size > maxBytes,
  };
}

// Same-shape convenience for the (majority) call sites that have no retry loop of their own: a
// caught identity mismatch becomes the same STALE_SESSION rejection those sites already use for
// "content changed under us", rather than a raw error surfacing as an opaque 500.
async function readContainedPrefixOrStale(
  targetPath: string,
  fs: WorkspaceFs,
  identity: WorkspaceStat,
  maxBytes: number,
): Promise<{ readonly buffer: Buffer; readonly truncated: boolean }> {
  try {
    return await readContainedBytes(targetPath, fs, identity, maxBytes);
  } catch (error) {
    if (error instanceof WorkspaceDescriptorReadError) throw stalePathError();
    throw error;
  }
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise<string>((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let capped = false;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        if (!capped) {
          capped = true;
          chunks.length = 0;
          reject(new BodyTooLargeError());
          req.resume();
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!capped) resolveBody(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

export async function readJsonObject(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Record<string, unknown> | RouteResult> {
  let raw: string;
  try {
    raw = await readBody(req, maxBytes);
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      return {
        status: 413,
        body: errorBody("PAYLOAD_TOO_LARGE", "Request body exceeds the size limit."),
      };
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = raw.length === 0 ? {} : JSON.parse(raw);
  } catch {
    return { status: 400, body: errorBody("BAD_REQUEST", "Request body is not valid JSON.") };
  }
  if (!isRecord(parsed)) {
    return { status: 400, body: errorBody("BAD_REQUEST", "Request body must be a JSON object.") };
  }
  return parsed;
}

function basePreview(target: ResolvedTarget): FilesPreviewBase {
  const name = basename(target.relativePath);
  const extension = extensionOf(name);
  return {
    root: target.root,
    path: target.relativePath,
    name,
    sizeBytes: target.stats.size,
    modifiedAt: target.stats.mtimeMs,
    extension,
    mime: mimeOf(extension),
    symlink: target.symlink,
  };
}

function imagePreviewUrl(base: FilesPreviewBase): string {
  const params = new URLSearchParams({
    root: base.root,
    path: base.path,
    v: `${String(base.sizeBytes)}-${String(Math.floor(base.modifiedAt))}`,
  });
  return `/api/files/preview/image?${params.toString()}`;
}

function imagePreview(target: ResolvedTarget, base: FilesPreviewBase): FilesPreviewResponse {
  if (target.stats.size > MAX_IMAGE_PREVIEW_BYTES) {
    return { ...base, kind: "binary", reason: "too_large", maxBytes: MAX_IMAGE_PREVIEW_BYTES };
  }
  return {
    ...base,
    kind: "image",
    url: imagePreviewUrl(base),
    maxBytes: MAX_IMAGE_PREVIEW_BYTES,
  };
}

interface DecodedPreview {
  readonly buffer: Buffer;
  readonly truncated: boolean;
  readonly decoded: NonNullable<ReturnType<typeof decodeTextFileBytes>>;
}

async function readTextPreview(
  target: ResolvedTarget,
  maxBytes: number,
): Promise<DecodedPreview | undefined> {
  const prefix = await readContainedPrefixOrStale(target.path, target.fs, target.identity, 4096);
  const prefixText = decodeTextFileBytes(prefix.buffer, {
    scopePath: target.relativePath,
    allowIncompleteTail: prefix.truncated,
  });
  if (prefixText === undefined) return undefined;
  if (!prefix.truncated) return { ...prefix, decoded: prefixText };
  const bytes = await readContainedPrefixOrStale(target.path, target.fs, target.identity, maxBytes);
  const decoded = decodeTextFileBytes(bytes.buffer, {
    scopePath: target.relativePath,
    allowIncompleteTail: bytes.truncated,
  });
  return decoded === undefined ? undefined : { ...bytes, decoded };
}

async function textPreview(
  target: ResolvedTarget,
  base: FilesPreviewBase,
  redactor: UiHandlerDeps["redactor"],
): Promise<FilesPreviewResponse> {
  const maxBytes =
    target.stats.size > MAX_RECURSIVE_TEXT_FILE_BYTES
      ? MAX_TEXT_PREVIEW_BYTES
      : MAX_RECURSIVE_TEXT_FILE_BYTES;
  const preview = await readTextPreview(target, maxBytes);
  if (preview === undefined) return { ...base, kind: "binary", reason: "unsupported" };
  const { decoded, buffer, truncated } = preview;
  const redacted = redactor(decoded.text);
  return {
    ...base,
    kind: "text",
    content: typeof redacted === "string" ? redacted : decoded.text,
    sourceTextBytesRead: buffer.length,
    truncated,
    maxBytes,
    canEdit:
      decoded.encoding === "utf-8" &&
      target.stats.size <= MAX_TEXT_PREVIEW_BYTES &&
      isEditableUtf8File(
        base.extension,
        buffer.subarray(0, 4096),
        target.relativePath,
        buffer.length > 4096,
      ),
  };
}

// Issue #1197: content-free document version. The hash is a one-way SHA-256 of the editable
// UTF-8 content — it never echoes the content itself.
function documentVersion(content: string, stats: Stats): EditorDocumentVersion {
  return { sizeBytes: stats.size, modifiedAt: stats.mtimeMs, contentHash: sha256Hex(content) };
}

function editorSession(version: EditorDocumentVersion): EditorDocumentSession {
  return { schemaVersion: EDITOR_SESSION_SCHEMA_VERSION, version };
}

function statsMatch(left: Stats, right: Stats): boolean {
  return left.size === right.size && left.mtimeMs === right.mtimeMs;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => {
    setTimeout(resolveSleep, ms);
  });
}

function staleSessionOpenError(): FilesError {
  return new FilesError(
    409,
    "STALE_SESSION",
    "This file changed while it was being opened. Reload it before editing.",
  );
}

// A descriptor-read failure is TERMINAL here, never an attempt the loop below may spend budget on.
// `target.identity` is the FULL admission-time snapshot (see ResolvedTarget.identity) and
// readFileBytes compares all of it, so a plain in-place edit between admission and this read fails
// the descriptor check and would fail it identically on every retry -- the earlier retry path could
// not recover, it only burned the budget and two 25ms sleeps before reporting the same
// STALE_SESSION. Refreshing the snapshot from the live path to make the retry "work" is the one
// repair that must never be made: it would re-admit whatever inode now sits at the path.
async function readAdmittedEditableBytes(target: ResolvedTarget): Promise<Buffer> {
  try {
    return (
      await readContainedBytes(target.path, target.fs, target.identity, MAX_TEXT_PREVIEW_BYTES)
    ).buffer;
  } catch (error) {
    if (error instanceof WorkspaceDescriptorReadError) throw staleSessionOpenError();
    throw error;
  }
}

async function readStableEditableContent(
  target: ResolvedTarget,
): Promise<{ readonly content: string; readonly stats: Stats }> {
  let before = target.stats;
  for (let attempt = 0; attempt < STABLE_CONTENT_READ_ATTEMPTS; attempt += 1) {
    if (before.size > MAX_TEXT_PREVIEW_BYTES) {
      throw new FilesError(
        413,
        "FILE_TOO_LARGE",
        `This file is too large to edit here (limit ${String(MAX_TEXT_PREVIEW_BYTES)} bytes).`,
      );
    }
    const buffer = await readAdmittedEditableBytes(target);
    const content = decodeUtf8(buffer);
    if (content === null || buffer.includes(0)) {
      throw new FilesError(400, "UNSUPPORTED_FILE", "This file cannot be edited in the workspace.");
    }
    const after = await stat(target.path);
    if (statsMatch(before, after)) return { content, stats: after };
    before = after;
    if (attempt < STABLE_CONTENT_READ_ATTEMPTS - 1) {
      await sleep(STABLE_CONTENT_RETRY_DELAY_MS); // NOSONAR typescript:S9382 -- a retry re-reads only after the previous read saw the file change
    }
  }
  throw staleSessionOpenError();
}

// Bounded re-read (mirrors the content-classification read): if the file grew past the editable
// limit between the stat and this read, treat the truncated result as a mismatch. A caught
// identity mismatch (readContainedBytes) is the same "changed under us" signal -- it folds into a
// false return exactly like a hash difference would, rather than a distinct error.
async function currentContentMatchesHash(
  target: ResolvedTarget,
  contentHash: string,
): Promise<boolean> {
  let current: { readonly buffer: Buffer; readonly truncated: boolean } | undefined;
  try {
    current = await readContainedBytes(
      target.path,
      target.fs,
      target.identity,
      MAX_TEXT_PREVIEW_BYTES,
    );
  } catch (error) {
    if (!(error instanceof WorkspaceDescriptorReadError)) throw error;
  }
  if (current === undefined || current.truncated) return false;
  const currentContent = decodeUtf8(current.buffer);
  return (
    currentContent !== null &&
    !current.buffer.includes(0) &&
    sha256Hex(currentContent) === contentHash
  );
}

// Issue #1197: version-aware optimistic concurrency. Rejects a save when the on-disk document no
// longer matches the revision the editor opened. Size/mtime are compared first so the content is
// only re-read (bounded by the editable size limit) when those cheap signals match.
async function assertSessionNotStale(
  target: ResolvedTarget,
  baseVersion: EditorDocumentVersion,
): Promise<void> {
  const sizeMatches = target.stats.size === baseVersion.sizeBytes;
  const mtimeMatches = Math.abs(target.stats.mtimeMs - baseVersion.modifiedAt) <= 1;
  const hashMatches =
    sizeMatches &&
    mtimeMatches &&
    target.stats.size <= MAX_TEXT_PREVIEW_BYTES &&
    (await currentContentMatchesHash(target, baseVersion.contentHash));
  if (!sizeMatches || !mtimeMatches || !hashMatches) {
    throw new FilesError(
      409,
      "STALE_SESSION",
      "This file changed since it was opened. Reload it before saving again.",
    );
  }
}

// Optimistic-concurrency gate for a save. The version-aware baseVersion check (Issue #1197)
// supersedes the legacy mtime-only `expectedModifiedAt` check; either may be absent (forced save).
async function assertNoWriteConflict(
  target: ResolvedTarget,
  baseVersion: EditorDocumentVersion | undefined,
  expectedModifiedAt: number | undefined,
): Promise<void> {
  if (baseVersion !== undefined) {
    await assertSessionNotStale(target, baseVersion);
    return;
  }
  if (expectedModifiedAt !== undefined && Math.abs(target.stats.mtimeMs - expectedModifiedAt) > 1) {
    throw new FilesError(
      409,
      "WRITE_CONFLICT",
      "This file changed on disk. Reload it before saving again.",
    );
  }
}

async function editableTextContent(target: ResolvedTarget): Promise<FilesContentResponse> {
  const snapshot = await readStableEditableContent(target);
  const stableTarget = { ...target, stats: snapshot.stats };
  const base = basePreview(stableTarget);
  return {
    ...base,
    content: snapshot.content,
    maxBytes: MAX_TEXT_PREVIEW_BYTES,
    session: editorSession(documentVersion(snapshot.content, snapshot.stats)),
  };
}

export async function readFilesContent(
  store: UiStore,
  rootInput: string | null,
  pathInput: string | null,
  redactor: FilesMetadataRedactor = staticFilesMetadataRedactor,
  resolvedRoot?: ResolvedProjectRoot,
): Promise<FilesContentResponse> {
  const target = await resolveInsideRoot(store, rootInput, pathInput, redactor, resolvedRoot);
  if (!target.stats.isFile()) {
    throw new FilesError(400, "NOT_FILE", "The requested path is not a file.");
  }
  const base = basePreview(target);
  const prefix = await readContainedPrefixOrStale(
    target.path,
    target.fs,
    target.identity,
    Math.min(target.stats.size, 4096),
  );
  if (!isEditableUtf8File(base.extension, prefix.buffer, target.relativePath, prefix.truncated)) {
    throw new FilesError(400, "UNSUPPORTED_FILE", "This file cannot be edited in the workspace.");
  }
  return editableTextContent(target);
}

/**
 * Containment for a workspace-relative path that does NOT require the file to be there (#2616).
 *
 * The route path this replaced realpathed the candidate and 404d when it was gone — correct for a
 * read of live bytes, wrong for a record ABOUT a file. Local history's whole purpose is surviving
 * the file: recovering a deleted or renamed one is the case that matters most, and re-resolving the
 * stored path against the live filesystem is exactly what denied it.
 *
 * The guards that do not depend on existence still run in full: normalization (absolute, NUL, `..`
 * escape), metadata redaction, and the deny list — on the relative path, and again on the deepest
 * part of the path that still resolves, so a path that has since become a symlink out of the root
 * stays denied whether or not its leaf survived.
 *
 * It deliberately returns no absolute path. A caller that wants bytes must resolve them itself
 * through a live read; handing back an unresolved candidate under the same shape a realpathed
 * identity uses is how a symlink out of the root would eventually get written through.
 */
export async function resolveContainedEditorFilePath(
  store: UiStore,
  rootInput: string | null,
  pathInput: string | null,
  redactor: FilesMetadataRedactor = staticFilesMetadataRedactor,
  // KEIKO-0927: optional pre-resolved root -- callers that already resolved the root for a
  // different check (e.g. rootScope() derivation) can pass it here to avoid the second
  // resolveRoot syscall for the same rootInput within one request.
  resolvedRoot?: ResolvedProjectRoot,
): Promise<ContainedEditorFilePath> {
  const root = resolvedRoot ?? (await resolveUnscopedRoot(store, rootInput, redactor));
  const relativePath = normalizeRelativePath(pathInput);
  assertMetadataSafe(relativePath, redactor);
  if (relativePath.length === 0) {
    throw new FilesError(400, "BAD_PATH", "The path must be relative to the selected root.");
  }
  if (pathIsDenied(relativePath)) {
    throw new FilesError(403, "DENIED", DENIED_MESSAGE);
  }
  const candidate = nativePath(root.realRoot, relativePath);
  if (!isContained(root.realRoot, candidate)) {
    throw new FilesError(403, "PATH_ESCAPE", "The requested path is outside the selected root.");
  }
  await assertResolvedPathContained(root.realRoot, candidate, redactor);
  return { realRoot: root.realRoot, relativePath };
}

/**
 * Holds the deepest existing part of the candidate to the realpath containment a live read gets.
 *
 * Resolving only the leaf is not enough: `realpath` fails on a missing leaf, so a dangling entry
 * under a directory symlinked OUT of the root would skip every check below. Walking up to the first
 * segment that does resolve means an escaping ancestor is caught even when nothing exists at the
 * requested path.
 */
async function assertResolvedPathContained(
  realRoot: string,
  candidate: string,
  redactor: FilesMetadataRedactor,
): Promise<void> {
  let current = candidate;
  while (isContained(realRoot, current)) {
    const resolved = await resolvedIfPresent(current);
    if (resolved === undefined) {
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
      continue;
    }
    if (!isContained(realRoot, resolved)) {
      throw new FilesError(403, "PATH_ESCAPE", "The requested path is outside the selected root.");
    }
    const resolvedRelativePath = rootRelativePosixPath(realRoot, resolved);
    assertMetadataSafe(resolvedRelativePath, redactor);
    if (pathIsDenied(resolvedRelativePath)) {
      throw new FilesError(403, "DENIED", DENIED_MESSAGE);
    }
    return;
  }
  // The walk ran past the root without resolving anything, so containment was never actually
  // verified. Absence of proof is not proof of containment: refuse.
  throw new FilesError(403, "DENIED", DENIED_MESSAGE);
}

// `undefined` means the path is definitively NOT THERE — the only condition under which walking to
// the parent is sound. Every other failure (EACCES, EPERM, ELOOP, EIO) means the answer could not
// be obtained, and a guard that cannot obtain an answer must not supply a permissive one.
async function resolvedIfPresent(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw new FilesError(403, "DENIED", DENIED_MESSAGE);
  }
}

// Only DISAPPEARANCE is staleness. A revoked permission (EACCES/EPERM) or an I/O failure is not a
// concurrent rename, and collapsing it into 409 STALE_PATH would hide a 403 DENIED or 500 IO_ERROR
// behind a retryable-looking status for both the client and diagnostics. Exported so the mapping is
// testable directly rather than by provoking a platform-specific errno.
export function classifyInLockRefreshFailure(error: unknown): FilesError {
  const code =
    typeof error === "object" && error !== null ? (error as NodeJS.ErrnoException).code : undefined;
  return code === "ENOENT" || code === "ENOTDIR" ? stalePathError() : mapNodeFsError(error);
}

/**
 * Per-operation test hooks for the KEIKO-0495 critical section. Passed with the save it belongs to,
 * never held in module state: a module-level slot survives a failed or timed-out test and can then
 * stall or misroute an unrelated save in the same worker.
 *
 * `onQueued` fires immediately before the writer queues on its key; `afterConflictCheck` is awaited
 * right after the conflict check and before the write, which is where a concurrency test needs to
 * hold a writer. Both are undefined in production.
 */
export interface FileWriteTestControl {
  readonly onQueued?: (() => void) | undefined;
  readonly afterConflictCheck?: (() => Promise<void> | void) | undefined;
}

// The serialized verify->write critical section (KEIKO-0495). Extracted so
// writeResolvedFilesContent stays within its function-length bound.
async function verifyThenWrite(args: {
  readonly target: ResolvedTarget;
  /** The byte order mark the file starts with, or nothing. */
  readonly mark: string;
  readonly content: string;
  readonly expectedModifiedAt?: number | undefined;
  readonly baseVersion?: EditorDocumentVersion | undefined;
  readonly beforeWrite?:
    | ((content: string) => NonNullable<FilesContentWireResponse["localHistoryProtection"]>)
    | undefined;
  readonly testControl?: FileWriteTestControl | undefined;
}): Promise<{
  readonly localHistoryProtection: FilesContentWireResponse["localHistoryProtection"];
  readonly updatedStats: Stats;
}> {
  // Re-stat INSIDE the lock. `args.target.stats` was captured before queuing, so a queued
  // request would otherwise re-run the conflict check against its own pre-lock snapshot and
  // never see the winner's write — surfacing an unrelated STALE_PATH from the rename guard
  // instead of the STALE_SESSION / WRITE_CONFLICT this check exists to report.
  // A delete or rename between resolveInsideRoot() and this in-lock stat rejects with a raw
  // ENOENT. runFilesHandler only translates FilesError, so without this it would surface as an
  // opaque 500 instead of the 409 STALE_PATH that writeExistingResolvedFile already produces
  // for exactly this race.
  let refreshedStats;
  try {
    refreshedStats = await stat(args.target.path);
  } catch (error) {
    throw classifyInLockRefreshFailure(error);
  }
  const refreshed: ResolvedTarget = { ...args.target, stats: refreshedStats };
  // The refreshed stats feed the CONFLICT CHECK only. The write deliberately keeps guarding
  // against the ORIGINAL resolved identity: assertResolvedTargetStillCurrent compares against
  // `target.stats`, so handing it the refreshed snapshot would make it accept whatever inode now
  // sits at the path — including a file an unrelated actor created there after a delete or rename,
  // which this mutex does not cover — and a tokenless save would silently overwrite it.
  // The cost is that the second of two chained forced saves fails with STALE_PATH. Fail-closed is
  // the right side of that trade: a recoverable STALE_PATH beats a silent clobber. Telling
  // "replaced by a previous holder of this key" apart from "replaced by a stranger" needs per-key
  // identity tracking; tracked as follow-up on #2901.
  await assertNoWriteConflict(refreshed, args.baseVersion, args.expectedModifiedAt);
  await args.testControl?.afterConflictCheck?.();
  let protection: FilesContentWireResponse["localHistoryProtection"];
  if (args.beforeWrite !== undefined) {
    const current = await readStableEditableContent(args.target);
    protection = args.beforeWrite(current.content);
  }
  return {
    localHistoryProtection: protection,
    updatedStats: await writeExistingResolvedFile(args.target, args.mark + args.content),
  };
}

// The byte order mark is the file's encoding signature, not text: reading strips it, so the person
// never sees it and cannot mean to remove it. A save keeps the mark the file has, as a patch does.
const BYTE_ORDER_MARK = "\uFEFF";
const BYTE_ORDER_MARK_BYTES = Buffer.from(BYTE_ORDER_MARK, "utf8");
function byteOrderMarkToKeep(current: Buffer, content: string): string {
  const marked = current.subarray(0, BYTE_ORDER_MARK_BYTES.length).equals(BYTE_ORDER_MARK_BYTES);
  return marked && !content.startsWith(BYTE_ORDER_MARK) ? BYTE_ORDER_MARK : "";
}

function assertEditableSize(text: string): void {
  if (Buffer.byteLength(text, "utf8") <= MAX_TEXT_PREVIEW_BYTES) return;
  throw new FilesError(
    413,
    "FILE_TOO_LARGE",
    `This file is too large to edit here (limit ${String(MAX_TEXT_PREVIEW_BYTES)} bytes).`,
  );
}

async function writeResolvedFilesContent(args: {
  readonly target: ResolvedTarget;
  readonly testControl?: FileWriteTestControl | undefined;
  readonly content: string;
  readonly expectedModifiedAt?: number | undefined;
  readonly baseVersion?: EditorDocumentVersion | undefined;
  readonly beforeWrite?:
    | ((content: string) => NonNullable<FilesContentWireResponse["localHistoryProtection"]>)
    | undefined;
  readonly correlationId?: string | undefined;
}): Promise<FilesContentResponse> {
  if (!args.target.stats.isFile()) {
    throw new FilesError(400, "NOT_FILE", "The requested path is not a file.");
  }
  const base = basePreview(args.target);
  const prefix = await readContainedPrefixOrStale(
    args.target.path,
    args.target.fs,
    args.target.identity,
    Math.min(args.target.stats.size, 4096),
  );
  if (
    !isEditableUtf8File(base.extension, prefix.buffer, args.target.relativePath, prefix.truncated)
  ) {
    throw new FilesError(400, "UNSUPPORTED_FILE", "This file cannot be edited in the workspace.");
  }
  const mark = byteOrderMarkToKeep(prefix.buffer, args.content);
  assertEditableSize(mark + args.content);
  // KEIKO-0495: verify-then-write is a check-then-act. Two saves carrying the same baseVersion
  // could both clear assertNoWriteConflict and the second would silently overwrite the first, with
  // no STALE_SESSION for the loser. Serialising the whole verify→write region per file makes the
  // loser re-verify against the winner's result and fail closed as it should. This REUSES the
  // shared WorkspaceMutexRegistry rather than introducing a second locking mechanism; the existing
  // conflict checks are untouched and still do the deciding.
  args.testControl?.onQueued?.();
  // A save waits for a runtime revert write in flight in this workspace and lands right after it,
  // so the person's edit is the newer one (`nativeWriteGate.ts`).
  const { localHistoryProtection, updatedStats } = await runHumanWriteOrBusy(
    args.target.realRoot,
    () =>
      fileWriteMutex.runExclusive(fileWriteKeys(args.target.path), () =>
        verifyThenWrite({ ...args, mark }),
      ),
    args.correlationId,
  );
  return {
    ...base,
    sizeBytes: updatedStats.size,
    modifiedAt: updatedStats.mtimeMs,
    content: args.content,
    maxBytes: MAX_TEXT_PREVIEW_BYTES,
    session: editorSession(documentVersion(args.content, updatedStats)),
    ...(localHistoryProtection === undefined ? {} : { localHistoryProtection }),
  };
}

export async function writeFilesContent(args: {
  readonly store: UiStore;
  readonly testControl?: FileWriteTestControl | undefined;
  readonly rootInput: string | null;
  readonly pathInput: string | null;
  readonly content: string;
  readonly expectedModifiedAt?: number | undefined;
  readonly baseVersion?: EditorDocumentVersion | undefined;
  readonly redactor?: FilesMetadataRedactor | undefined;
  readonly resolvedRoot?: ResolvedProjectRoot | undefined;
  readonly correlationId?: string | undefined;
}): Promise<FilesContentResponse> {
  const target = await resolveInsideRoot(
    args.store,
    args.rootInput,
    args.pathInput,
    args.redactor ?? staticFilesMetadataRedactor,
    args.resolvedRoot,
  );
  return writeResolvedFilesContent({
    target,
    content: args.content,
    expectedModifiedAt: args.expectedModifiedAt,
    baseVersion: args.baseVersion,
    testControl: args.testControl,
    correlationId: args.correlationId,
  });
}

// ---------------------------------------------------------------------------
// Filesystem mutations (create / rename / delete) for the Files widget.
//
// Every mutation reuses the SAME containment model as the read surface: the root is realpath-resolved,
// the target (or, for a create, its parent) is resolved through symlinks and re-checked for
// containment and against the deny-list, and metadata is redaction-checked. Mutations are
// non-destructive by default — a create never overwrites (atomic O_EXCL), a rename refuses an
// existing destination, and symlinks are rejected rather than silently dereferenced. The deny-list
// (.git, node_modules, secrets, build output) is enforced on both source and destination, so a
// mutation can never reach an excluded path even though it is otherwise inside the root.
// ---------------------------------------------------------------------------

export interface FilesMutationResponse {
  // Echo of the root identity the request used (registered project path or arbitrary absolute root).
  readonly root: string;
  // Canonical root-relative POSIX path of the affected entry (the NEW path for create and rename).
  readonly path: string;
  // For a rename, the prior root-relative path, so the client can re-home open editor tabs.
  readonly previousPath?: string;
  readonly kind: FilesEntryKind;
}

// errno → client-safe (status, code, message), one row per outcome. fs.cp reports collisions and
// shape mismatches with bespoke ERR_FS_CP_* codes, so each row groups every code that should map to
// the same response. A flat table keeps mapNodeFsError a single lookup (no branch-per-code) and well
// under the complexity budget. None of these messages echoes a path or the raw OS string.
const FS_ERRNO_TABLE: readonly (readonly [readonly string[], number, string, string])[] = [
  // `fs.cp` reports a no-overwrite collision with its own code, not the bare EEXIST.
  [
    ["EEXIST", "ENOTEMPTY", "ERR_FS_CP_EEXIST"],
    409,
    "ALREADY_EXISTS",
    "An entry with that name already exists.",
  ],
  [["ENOENT"], 404, "NOT_FOUND", "The requested path was not found."],
  // `fs.cp` shape-mismatch / invalid-argument codes (e.g. copying a dir over a file) → bad request.
  [
    [
      "ERR_FS_CP_DIR_TO_NON_DIR",
      "ERR_FS_CP_NON_DIR_TO_DIR",
      "ERR_FS_CP_EINVAL",
      "ERR_FS_CP_FIFO_PIPE_OR_SOCKET",
    ],
    400,
    "BAD_PATH",
    "This entry cannot be copied here.",
  ],
  [["EACCES", "EPERM"], 403, "DENIED", DENIED_MESSAGE],
  [["EXDEV"], 400, "CROSS_DEVICE", "This move crosses filesystems and is not supported here."],
  [["ENOTDIR"], 400, "NOT_DIRECTORY", "Part of the path is not a folder."],
  [["EISDIR"], 400, "IS_DIRECTORY", "The target is a folder."],
];

const FS_ERRNO_LOOKUP: ReadonlyMap<string, readonly [number, string, string]> = new Map(
  FS_ERRNO_TABLE.flatMap(([codes, status, code, message]) =>
    codes.map((errno) => [errno, [status, code, message] as const] as const),
  ),
);

// Translate a Node fs errno into a FilesError without ever echoing the absolute path or the raw OS
// message back to the client — mirroring the non-probeable DENIED_MESSAGE discipline. A FilesError is
// passed through unchanged; an unrecognised error becomes a generic 500 so an internal detail (e.g.
// a path embedded in the OS message) cannot leak through the response body.
function mapNodeFsError(error: unknown): FilesError {
  if (error instanceof FilesError) return error;
  const code =
    typeof error === "object" && error !== null ? (error as NodeJS.ErrnoException).code : undefined;
  const mapped = code !== undefined ? FS_ERRNO_LOOKUP.get(code) : undefined;
  if (mapped !== undefined) {
    return new FilesError(mapped[0], mapped[1], mapped[2]);
  }
  return new FilesError(500, "IO_ERROR", "The file operation could not be completed.");
}

interface ResolvedCreationTarget {
  readonly root: string;
  readonly realRoot: string;
  readonly relativePath: string;
  readonly path: string;
  // #3347 owner P1: a destination has no admitted identity yet (nothing is there), so the thing a
  // create/rename/copy effect re-proves is its PARENT. That re-proof has to run on the admitted
  // capability, exactly like an existing entry's, or the same swapped-root pathname walks straight
  // out of the workspace through a bare node:fs realpath.
  readonly fs: WorkspaceFs;
}

// Resolve a path that should NOT exist yet (a create destination, or a rename target). The PARENT
// directory must already exist; it is resolved through symlinks and re-checked for containment and
// deny so a link in the parent chain cannot redirect the new entry outside the root. The final name
// is validated as a single, safe path segment.
// The final segment of a new entry must be a single, safe name (the parent path was already split
// off and validated). normalizeRelativePath has already rejected NUL/absolute/`..`-escape inputs.
function assertSafeLeafName(name: string): void {
  if (name.length === 0 || name === "." || name === "..") {
    throw new FilesError(400, "BAD_PATH", "The new entry name is not valid.");
  }
}

// Resolve the directory a new entry will be created in: it must already exist, be a directory,
// resolve (through symlinks) to a path inside the root, and not be deny-listed.
function resolveContainedParentDir(
  fs: WorkspaceFs,
  realRoot: string,
  parentRelative: string,
): string {
  const parentNative = nativePath(realRoot, parentRelative === "." ? "" : parentRelative);
  let realParent: string;
  try {
    realParent = fs.realPath(parentNative);
  } catch {
    throw new FilesError(404, "PARENT_NOT_FOUND", "The destination folder does not exist.");
  }
  if (!fs.stat(realParent).isDirectory) {
    throw new FilesError(400, "NOT_DIRECTORY", "The destination is not a folder.");
  }
  if (!isContained(realRoot, realParent)) {
    throw new FilesError(403, "PATH_ESCAPE", "The destination is outside the selected root.");
  }
  const parentRelReal = rootRelativePosixPath(realRoot, realParent);
  if (parentRelReal.length > 0 && pathIsDenied(parentRelReal)) {
    throw new FilesError(403, "DENIED", DENIED_MESSAGE);
  }
  return realParent;
}

async function resolveCreationTarget(
  store: UiStore,
  rootInput: string | null,
  pathInput: string | null,
  redactor: FilesMetadataRedactor,
  resolvedRoot?: ResolvedProjectRoot,
): Promise<ResolvedCreationTarget> {
  const root = resolvedRoot ?? (await resolveUnscopedRoot(store, rootInput, redactor));
  const relativePath = normalizeRelativePath(pathInput);
  if (relativePath.length === 0) {
    throw new FilesError(400, "BAD_PATH", "A new entry needs a name inside the selected root.");
  }
  assertMetadataSafe(relativePath, redactor);
  // Deny check runs before any existence probe so a denied path is never distinguishable by status.
  if (pathIsDenied(relativePath)) {
    throw new FilesError(403, "DENIED", DENIED_MESSAGE);
  }
  const name = pathPosix.basename(relativePath);
  assertSafeLeafName(name);
  const fs = root.access.fs;
  const realParent = resolveContainedParentDir(fs, root.realRoot, pathPosix.dirname(relativePath));
  const targetNative = join(realParent, name);
  if (!isContained(root.realRoot, targetNative)) {
    throw new FilesError(403, "PATH_ESCAPE", "The destination is outside the selected root.");
  }
  const targetRel = rootRelativePosixPath(root.realRoot, targetNative);
  assertMetadataSafe(targetRel, redactor);
  if (pathIsDenied(targetRel)) {
    throw new FilesError(403, "DENIED", DENIED_MESSAGE);
  }
  return {
    root: root.root,
    realRoot: root.realRoot,
    relativePath: targetRel,
    path: targetNative,
    fs,
  };
}

function assertCreationParentStillContained(target: ResolvedCreationTarget): void {
  assertAdmittedPathCurrent(
    { realRoot: target.realRoot, path: dirname(target.path), fs: target.fs },
    "The destination is outside the selected root.",
  );
}

// The single mutation-boundary guard: every mutating effect on an admitted entry (delete, rename,
// copy source, and both halves of the atomic write) calls this IMMEDIATELY before it acts, so the
// admitted identity is re-proved through the admitted capability rather than assumed to have held
// since resolveInsideRoot returned (#3347 owner P1).
async function assertResolvedTargetStillCurrent(target: ResolvedTarget): Promise<Stats> {
  assertAdmittedIdentityCurrent(target);
  let current: Stats;
  try {
    current = await lstat(target.path);
  } catch {
    throw stalePathError();
  }
  if (current.isSymbolicLink() || !sameFileIdentity(target.stats, current)) {
    throw stalePathError();
  }
  return current;
}

function assertStillTheSameKind(current: Stats, kind: FilesEntryKind): void {
  if ((kind === "directory") !== current.isDirectory()) throw stalePathError();
}

function assertCreatedEntryKind(current: WorkspaceStat, kind: FilesEntryKind): void {
  if (current.isSymbolicLink) {
    throw new FilesError(400, "UNSUPPORTED", "Symbolic links cannot be created here.");
  }
  if (kind === "file" && !current.isFile) {
    throw new FilesError(400, "BAD_REQUEST", "The mutation did not create a file.");
  }
  if (kind === "directory" && !current.isDirectory) {
    throw new FilesError(400, "BAD_REQUEST", "The mutation did not create a directory.");
  }
}

function realpathOrStale(fs: WorkspaceFs, path: string): string {
  try {
    return fs.realPath(path);
  } catch {
    throw stalePathError();
  }
}

function lstatOrStale(fs: WorkspaceFs, path: string): WorkspaceStat {
  try {
    return fs.stat(path);
  } catch {
    throw stalePathError();
  }
}

function assertMutationRealPathContained(target: ResolvedCreationTarget, realTarget: string): void {
  if (!isContained(target.realRoot, realTarget)) {
    throw new FilesError(403, "PATH_ESCAPE", "The mutation escaped the selected root.");
  }
  const relativeReal = rootRelativePosixPath(target.realRoot, realTarget);
  if (relativeReal.length > 0 && pathIsDenied(relativeReal)) {
    throw new FilesError(403, "DENIED", DENIED_MESSAGE);
  }
}

function assertMutationEffectContained(target: ResolvedCreationTarget, kind: FilesEntryKind): void {
  assertCreatedEntryKind(lstatOrStale(target.fs, target.path), kind);
  assertMutationRealPathContained(target, realpathOrStale(target.fs, target.path));
}

async function assertCopiedTreeContainsNoSymlinks(
  fs: WorkspaceFs,
  realRoot: string,
  absolutePath: string,
): Promise<void> {
  const current = lstatOrStale(fs, absolutePath);
  if (current.isSymbolicLink) {
    throw new FilesError(400, "UNSUPPORTED", "Symbolic links cannot be copied here.");
  }
  const realCurrent = realpathOrStale(fs, absolutePath);
  if (!isContained(realRoot, realCurrent)) {
    throw new FilesError(403, "PATH_ESCAPE", "The copied entry escaped the selected root.");
  }
  const relativeReal = rootRelativePosixPath(realRoot, realCurrent);
  if (relativeReal.length > 0 && pathIsDenied(relativeReal)) {
    throw new FilesError(403, "DENIED", DENIED_MESSAGE);
  }
  if (!current.isDirectory) return;
  const dir = await opendir(absolutePath);
  for await (const entry of dir) {
    await assertCopiedTreeContainsNoSymlinks(fs, realRoot, join(absolutePath, entry.name));
  }
}

// #4429: on Windows `fs.cp` with `dereference: false` copies a nested directory JUNCTION as a real
// directory holding the junction target's files, so copying a contained folder pulled content from
// outside the root into it, and the post-copy audit then only ever saw ordinary contained entries.
// Node's lstat classifies a junction like a symbolic link, so this filter refuses every link of the
// source tree before `cp` acts on it: the copy never dereferences a link, on any platform. The
// post-copy audit stays as the second guard for an entry replaced while the copy ran.
async function refuseLinkedCopySource(sourcePath: string): Promise<boolean> {
  let current: Stats;
  try {
    current = await lstat(sourcePath);
  } catch {
    throw stalePathError();
  }
  if (current.isSymbolicLink()) {
    throw new FilesError(400, "UNSUPPORTED", "Symbolic links cannot be copied here.");
  }
  return true;
}

async function removeRefusedCopy(
  targetPath: string,
  correlationId: string | undefined,
): Promise<"removed" | "remove-failed"> {
  try {
    await rm(targetPath, { recursive: true, force: true });
    return "removed";
  } catch (error) {
    const diagnostic = serverDiagnosticFromError({
      correlationId: correlationIdOrUnknown(correlationId),
      operation: "files.copy.cleanup-failed",
      source: "files.copy",
      error,
      redact: () => "A refused copy could not be removed from the destination.",
    });
    emitServerDiagnostic(undefined, diagnostic);
    return "remove-failed";
  }
}

async function copyContainedEntry(
  source: ResolvedTarget,
  target: ResolvedCreationTarget,
  kind: FilesEntryKind,
  correlationId: string | undefined,
): Promise<void> {
  let stage: FilesCopyRefusalStage = "copy-filter";
  try {
    // `force:false` + `errorOnExist` refuse to overwrite; `dereference:false` plus the link filter
    // never follow a link (symbolic link or junction) out of the root.
    await cp(source.path, target.path, {
      recursive: kind === "directory",
      force: false,
      errorOnExist: true,
      dereference: false,
      filter: refuseLinkedCopySource,
    });
    stage = "post-copy-audit";
    assertMutationEffectContained(target, kind);
    await assertCopiedTreeContainsNoSymlinks(target.fs, target.realRoot, target.path);
  } catch (error) {
    if (!(error instanceof FilesError)) throw mapNodeFsError(error);
    const cleanup = await removeRefusedCopy(target.path, correlationId);
    recordFilesCopyRefusal({ stage, code: error.code, entryKind: kind, cleanup }, correlationId);
    throw error;
  }
}

const NOFOLLOW_WRITE_FLAG = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;

async function writeExistingResolvedFile(target: ResolvedTarget, content: string): Promise<Stats> {
  const tempPath = join(
    dirname(target.path),
    `.${basename(target.path)}.keiko-save.${String(process.pid)}.${randomUUID()}.tmp`,
  );
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    await assertResolvedTargetStillCurrent(target);
    const mode = target.stats.mode & 0o777 || 0o666;
    handle = await open(
      tempPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW_WRITE_FLAG,
      mode,
    );
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await assertResolvedTargetStillCurrent(target);
    await rename(tempPath, target.path);
    await fsyncDirectory(dirname(target.path));
    const updated = await stat(target.path);
    if (!updated.isFile()) throw stalePathError();
    return updated;
  } catch (error) {
    if (error instanceof FilesError) throw error;
    throw mapNodeFsError(error);
  } finally {
    await handle?.close().catch(() => undefined);
    await rm(tempPath, { force: true }).catch(() => undefined);
  }
}

async function fsyncDirectory(dir: string): Promise<void> {
  if (process.platform === "win32") return;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(dir, constants.O_RDONLY);
    await handle.sync();
  } catch {
    // Directory fsync is not supported by every filesystem. The temp file is still fsynced.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export async function createFilesEntry(args: {
  readonly store: UiStore;
  readonly rootInput: string | null;
  readonly pathInput: string | null;
  readonly kind: FilesEntryKind;
  readonly redactor?: FilesMetadataRedactor | undefined;
  readonly resolvedRoot?: ResolvedProjectRoot | undefined;
  readonly correlationId?: string | undefined;
}): Promise<FilesMutationResponse> {
  if (args.kind !== "file" && args.kind !== "directory") {
    throw new FilesError(400, "BAD_REQUEST", "A new entry must be a file or a directory.");
  }
  const target = await resolveCreationTarget(
    args.store,
    args.rootInput,
    args.pathInput,
    args.redactor ?? staticFilesMetadataRedactor,
    args.resolvedRoot,
  );
  try {
    await runHumanWriteOrBusy(
      target.realRoot,
      async () => {
        // Proven after the gate wait, which can last long: a parent swapped meanwhile is refused.
        assertCreationParentStillContained(target);
        if (args.kind === "directory") {
          // Non-recursive: the parent was just verified, and EEXIST surfaces as a clean 409.
          await mkdir(target.path);
        } else {
          // `wx` = O_CREAT | O_EXCL: atomically refuse to overwrite an existing entry AND refuse to
          // follow a final symlink, closing the create-time TOCTOU/symlink window.
          await writeFile(target.path, "", { flag: "wx" });
        }
      },
      args.correlationId,
    );
  } catch (error) {
    throw mapNodeFsError(error);
  }
  notifyHostLspWorkspaceFileChanged(target.realRoot, target.path, 1);
  return { root: target.root, path: target.relativePath, kind: args.kind };
}

// No-clobber guard for a rename. Refuses any pre-existing destination (lstat so a symlink there is
// detected too), with ONE exception: a pure case-only rename on a case-insensitive filesystem
// (macOS/Windows), where `lstat(newPath)` resolves to the SAME inode as the source — legitimate
// because it only changes the on-disk case. The exception is gated by realpath identity, never a raw
// string compare. rename() has no atomic no-overwrite flag in Node; containment + deny bound the
// residual TOCTOU window.
async function assertRenameDestinationFree(targetPath: string, sourcePath: string): Promise<void> {
  try {
    await lstat(targetPath);
  } catch {
    return; // destination does not exist — free to use
  }
  let resolved: string | null;
  try {
    resolved = await realpath(targetPath);
  } catch {
    resolved = null;
  }
  if (resolved !== sourcePath) {
    throw new FilesError(409, "ALREADY_EXISTS", "An entry with that name already exists.");
  }
}

interface RenameFilesEntryArgs {
  readonly store: UiStore;
  readonly rootInput: string | null;
  readonly pathInput: string | null;
  readonly newPathInput: string | null;
  // Issue 2.6: optional version-aware precondition. When supplied (only the editor/agent that read the
  // file holds it; the metadata-only tree does not), the rename is rejected with STALE_SESSION (409) if
  // the on-disk file changed since that revision — so a move never races a concurrent edit.
  readonly baseVersion?: EditorDocumentVersion | undefined;
  readonly redactor?: FilesMetadataRedactor | undefined;
  readonly resolvedRoot?: ResolvedProjectRoot | undefined;
  readonly correlationId?: string | undefined;
}

interface RenameFilesPlan {
  readonly source: ResolvedTarget;
  readonly target: ResolvedCreationTarget;
  readonly kind: FilesEntryKind;
}

function assertRenameRelativePathAllowed(sourcePath: string, targetPath: string): void {
  if (targetPath === sourcePath) {
    throw new FilesError(409, "ALREADY_EXISTS", "The new name matches the current name.");
  }
  if (targetPath.startsWith(`${sourcePath}/`)) {
    throw new FilesError(400, "BAD_PATH", "A folder cannot be moved into itself.");
  }
}

async function resolveRenameFilesPlan(args: RenameFilesEntryArgs): Promise<RenameFilesPlan> {
  const redactor = args.redactor ?? staticFilesMetadataRedactor;
  const source = await resolveInsideRoot(
    args.store,
    args.rootInput,
    args.pathInput,
    redactor,
    args.resolvedRoot,
  );
  if (source.relativePath.length === 0) {
    throw new FilesError(400, "BAD_PATH", "The root folder cannot be renamed.");
  }
  if (source.symlink) {
    throw new FilesError(400, "UNSUPPORTED", "Symbolic links cannot be renamed here.");
  }
  if (args.baseVersion !== undefined && source.stats.isFile()) {
    await assertSessionNotStale(source, args.baseVersion);
  }
  const kind: FilesEntryKind = source.stats.isDirectory() ? "directory" : "file";
  const target = await resolveCreationTarget(
    args.store,
    args.rootInput,
    args.newPathInput,
    redactor,
    args.resolvedRoot,
  );
  assertRenameRelativePathAllowed(source.relativePath, target.relativePath);
  await assertRenameDestinationFree(target.path, source.path);
  await assertResolvedTargetStillCurrent(source);
  assertCreationParentStillContained(target);
  return { source, target, kind };
}

async function executeContainedRename(
  source: ResolvedTarget,
  target: ResolvedCreationTarget,
  kind: FilesEntryKind,
): Promise<void> {
  try {
    await rename(source.path, target.path);
    try {
      assertMutationEffectContained(target, kind);
    } catch (error) {
      await rename(target.path, source.path).catch(() => undefined);
      throw error;
    }
  } catch (error) {
    if (error instanceof FilesError) throw error;
    throw mapNodeFsError(error);
  }
}

export async function renameFilesEntry(args: RenameFilesEntryArgs): Promise<FilesMutationResponse> {
  const { source, target, kind } = await resolveRenameFilesPlan(args);
  await runHumanWriteOrBusy(
    source.realRoot,
    async () => {
      // The plan was made before the wait: the entry is proven again, kind included, inside the gate.
      assertStillTheSameKind(await assertResolvedTargetStillCurrent(source), kind);
      assertCreationParentStillContained(target);
      await executeContainedRename(source, target, kind);
    },
    args.correlationId,
  );
  // LSP spec pair for a rename: the old path is Deleted, the new path is Created.
  notifyHostLspWorkspaceFileChanged(source.realRoot, source.path, 3);
  notifyHostLspWorkspaceFileChanged(target.realRoot, target.path, 1);
  return {
    root: target.root,
    path: target.relativePath,
    previousPath: source.relativePath,
    kind,
  };
}

export async function deleteFilesEntry(args: {
  readonly store: UiStore;
  readonly rootInput: string | null;
  readonly pathInput: string | null;
  // Issue 2.6: optional version-aware precondition (see renameFilesEntry) — rejects the delete with
  // STALE_SESSION (409) if the on-disk file changed since this revision.
  readonly baseVersion?: EditorDocumentVersion | undefined;
  readonly redactor?: FilesMetadataRedactor | undefined;
  readonly resolvedRoot?: ResolvedProjectRoot | undefined;
  readonly correlationId?: string | undefined;
}): Promise<FilesMutationResponse> {
  const target = await resolveInsideRoot(
    args.store,
    args.rootInput,
    args.pathInput,
    args.redactor ?? staticFilesMetadataRedactor,
    args.resolvedRoot,
  );
  if (target.relativePath.length === 0) {
    throw new FilesError(400, "BAD_PATH", "The root folder cannot be deleted.");
  }
  if (target.symlink) {
    throw new FilesError(400, "UNSUPPORTED", "Symbolic links cannot be deleted here.");
  }
  if (args.baseVersion !== undefined && target.stats.isFile()) {
    await assertSessionNotStale(target, args.baseVersion);
  }
  const kind: FilesEntryKind = target.stats.isDirectory() ? "directory" : "file";
  await assertResolvedTargetStillCurrent(target);
  // `recursive` removes a non-empty folder, matching editor expectations. Containment + the deny-list
  // bound the blast radius to inside the selected root and away from .git/node_modules/secrets, and
  // symlinks are rejected above so `rm` never recurses THROUGH a link out of the root.
  try {
    await runHumanWriteOrBusy(
      target.realRoot,
      async () => {
        // Proven again, kind included, inside the gate: `recursive` follows what is there now.
        const current = await assertResolvedTargetStillCurrent(target);
        assertStillTheSameKind(current, kind);
        await rm(target.path, { recursive: kind === "directory", force: false });
      },
      args.correlationId,
    );
  } catch (error) {
    throw mapNodeFsError(error);
  }
  notifyHostLspWorkspaceFileChanged(target.realRoot, target.path, 3);
  return { root: target.root, path: target.relativePath, kind };
}

/** The copy itself, inside the gate: the entry is proven again, kind included, after the wait. */
function copyInsideGate(
  source: ResolvedTarget,
  target: ResolvedCreationTarget,
  kind: FilesEntryKind,
  correlationId: string | undefined,
): Promise<void> {
  return runHumanWriteOrBusy(
    target.realRoot,
    async () => {
      assertStillTheSameKind(await assertResolvedTargetStillCurrent(source), kind);
      assertCreationParentStillContained(target);
      await copyContainedEntry(source, target, kind, correlationId);
    },
    correlationId,
  );
}

export async function copyFilesEntry(args: {
  readonly store: UiStore;
  readonly rootInput: string | null;
  readonly sourcePathInput: string | null;
  readonly destPathInput: string | null;
  readonly redactor?: FilesMetadataRedactor | undefined;
  readonly resolvedRoot?: ResolvedProjectRoot | undefined;
  readonly correlationId?: string | undefined;
}): Promise<FilesMutationResponse> {
  const redactor = args.redactor ?? staticFilesMetadataRedactor;
  // Source must exist, be contained, and not be denied or a symlink (we never dereference one).
  const source = await resolveInsideRoot(
    args.store,
    args.rootInput,
    args.sourcePathInput,
    redactor,
    args.resolvedRoot,
  );
  if (source.relativePath.length === 0) {
    throw new FilesError(400, "BAD_PATH", "The root folder cannot be copied.");
  }
  if (source.symlink) {
    throw new FilesError(400, "UNSUPPORTED", "Symbolic links cannot be copied here.");
  }
  const kind: FilesEntryKind = source.stats.isDirectory() ? "directory" : "file";
  // Destination resolves like a create target: parent must exist + be contained + non-denied.
  const target = await resolveCreationTarget(
    args.store,
    args.rootInput,
    args.destPathInput,
    redactor,
    args.resolvedRoot,
  );
  if (
    target.relativePath === source.relativePath ||
    target.relativePath.startsWith(`${source.relativePath}/`)
  ) {
    throw new FilesError(400, "BAD_PATH", "A folder cannot be copied into itself.");
  }
  await assertResolvedTargetStillCurrent(source);
  assertCreationParentStillContained(target);
  await copyInsideGate(source, target, kind, args.correlationId);
  // The copy created a new watched file at the destination; the source is untouched and needs no
  // event (mirrors renameFilesEntry's Deleted+Created pair, minus the Deleted half a copy never has).
  notifyHostLspWorkspaceFileChanged(target.realRoot, target.path, 1);
  return {
    root: target.root,
    path: target.relativePath,
    previousPath: source.relativePath,
    kind,
  };
}

/**
 * The exact bytes of one file inside a root the human connected (#4176). It is admitted like every
 * other Files read — realpath containment, the deny list, no managed-task root, and a descriptor
 * bound to the admitted file — but the content is raw, bounded and never redacted or decoded: it
 * is what the human reviewed by name, size and digest, and what Jira would store.
 *
 * `name` is the last segment of the path the caller asked for; `realRelativePath` is where the
 * bytes actually came from once symbolic links are resolved, so a caller can re-check the real
 * location against a selection (a link inside a selection may point outside it).
 */
export async function readConnectedFileBytes(
  deps: Pick<UiHandlerDeps, "store" | "redactor" | "managedTaskWorkspaceRoot">,
  rootInput: string,
  pathInput: string,
  maxBytes: number,
  correlationId: string,
): Promise<{
  readonly bytes: Buffer;
  readonly name: string;
  readonly realRelativePath: string;
}> {
  if (requiresConfiguredManagedWorkspaceAuthority(deps, rootInput)) {
    throw new FilesError(403, "DENIED", DENIED_MESSAGE);
  }
  const root = await resolveRoot(deps.store, rootInput, deps.redactor, correlationId);
  const target = await resolveInsideRoot(deps.store, rootInput, pathInput, deps.redactor, root);
  if (!target.stats.isFile()) {
    throw new FilesError(400, "NOT_FILE", "The requested path is not a file.");
  }
  if (target.identity.size > maxBytes) {
    throw new FilesError(413, "PAYLOAD_TOO_LARGE", "The file exceeds the size limit.");
  }
  const read = await readContainedPrefixOrStale(target.path, target.fs, target.identity, maxBytes);
  if (read.truncated) {
    throw new FilesError(413, "PAYLOAD_TOO_LARGE", "The file exceeds the size limit.");
  }
  return {
    bytes: read.buffer,
    name: basename(target.relativePath),
    realRelativePath: rootRelativePosixPath(target.realRoot, target.path),
  };
}

export async function readFilesPreview(
  store: UiStore,
  rootInput: string | null,
  pathInput: string | null,
  redactor: FilesMetadataRedactor = staticFilesMetadataRedactor,
  resolvedRoot?: ResolvedProjectRoot,
): Promise<FilesPreviewResponse> {
  const target = await resolveInsideRoot(store, rootInput, pathInput, redactor, resolvedRoot);
  if (!target.stats.isFile()) {
    throw new FilesError(400, "NOT_FILE", "The requested path is not a file.");
  }
  const base = basePreview(target);
  if (isImageExtension(base.extension)) return imagePreview(target, base);
  return textPreview(target, base, redactor);
}

export async function handleFilesTree(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runFilesHandler(async () => {
    const rootInput = ctx.url.searchParams.get("root");
    const resolvedRoot = await resolveRequestRoot(ctx, deps, rootInput);
    return {
      status: 200,
      body: await readFilesTree(
        deps.store,
        rootInput,
        ctx.url.searchParams.get("path"),
        deps.redactor,
        resolvedRoot,
      ),
    };
  });
}

export async function handleFilesSearch(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runFilesHandler(async () => {
    const rootInput = ctx.url.searchParams.get("root");
    const resolvedRoot = await resolveRequestRoot(ctx, deps, rootInput);
    const body = await searchFiles(
      deps.store,
      rootInput,
      ctx.url.searchParams.get("q") ?? ctx.url.searchParams.get("query"),
      parseSearchLimit(ctx.url.searchParams.get("limit")),
      deps.redactor,
      resolvedRoot,
    );
    recordFilesSearchCompleted(deps, ctx.correlationId, body);
    return { status: 200, body };
  });
}

export async function handleFilesPreview(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runFilesHandler(async () => {
    const rootInput = ctx.url.searchParams.get("root");
    const resolvedRoot = await resolveRequestRoot(ctx, deps, rootInput);
    return {
      status: 200,
      body: await readFilesPreview(
        deps.store,
        rootInput,
        ctx.url.searchParams.get("path"),
        deps.redactor,
        resolvedRoot,
      ),
    };
  });
}

// #3367 owner P1: the image route used to write the 200 headers from the admission-time size and
// only then open `target.path` with a bare createReadStream. A root or parent replaced in that gap
// redirected the open to a different inode -- possibly one outside the admitted root -- and the
// Content-Length already on the wire described a file the client never received. Previews are
// capped at MAX_IMAGE_PREVIEW_BYTES (3 MB), so the whole body is affordable to prove up front:
// the identity-bound read happens BEFORE any header is written, and the caller then sizes the
// response from the buffer it is about to send.
//
// The caller's `target.stats.size` test stays as the cheap early rejection; the `truncated` test
// here is the one taken against a size that has been proven, since readFileBytes only returns after
// the opened descriptor's snapshot matched `identity` in full. They can disagree: `stats` and
// `identity` are two separate stat calls made at admission, so a file that grew between them
// reaches this point with an over-cap identity. Refused, rather than short-sent as a valid image.
async function readAdmittedImageBytes(target: ResolvedTarget): Promise<Buffer> {
  const read = await readContainedPrefixOrStale(
    target.path,
    target.fs,
    target.identity,
    MAX_IMAGE_PREVIEW_BYTES,
  );
  if (read.truncated) {
    throw new FilesError(413, "PAYLOAD_TOO_LARGE", "The image exceeds the preview size limit.");
  }
  return read.buffer;
}

export async function handleFilesPreviewImage(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<HandlerOutcome> {
  try {
    const rootInput = ctx.url.searchParams.get("root");
    const resolvedRoot = await resolveRequestRoot(ctx, deps, rootInput);
    const target = await resolveInsideRoot(
      deps.store,
      rootInput,
      ctx.url.searchParams.get("path"),
      deps.redactor,
      resolvedRoot,
    );
    if (!target.stats.isFile()) {
      throw new FilesError(400, "NOT_FILE", "The requested path is not a file.");
    }
    const base = basePreview(target);
    if (!isImageExtension(base.extension)) {
      throw new FilesError(400, "UNSUPPORTED", "The requested file is not an image preview.");
    }
    if (target.stats.size > MAX_IMAGE_PREVIEW_BYTES) {
      throw new FilesError(413, "PAYLOAD_TOO_LARGE", "The image exceeds the preview size limit.");
    }
    const bytes = await readAdmittedImageBytes(target);
    // #4673: a session that ended while the image was read gets no bytes, and a delivered image is
    // never reused from the browser cache after its session, as for the PDF preview.
    const authority = watchByteStreamAuthority(
      ctx.req,
      ctx.res,
      "image-preview",
      ctx.correlationId,
    );
    authority.stop();
    if (authority.check()) return STREAMING;
    ctx.res.writeHead(200, {
      "Content-Type": base.mime,
      "Content-Length": String(bytes.byteLength),
      "Cache-Control": "no-store",
    });
    ctx.res.end(bytes);
    return STREAMING;
  } catch (error) {
    if (error instanceof FilesError) return filesErrorResult(error);
    throw error;
  }
}

interface FilesWriteFields {
  readonly rootInput: string;
  readonly pathInput: string;
  readonly content: string;
  readonly historyOrigin?: "pre-restore" | undefined;
}

function readFilesWriteFields(body: Record<string, unknown>): FilesWriteFields | null {
  const rootInput = typeof body.root === "string" ? body.root : null;
  const pathInput = typeof body.path === "string" ? body.path : null;
  const content = body.content;
  if (rootInput === null || pathInput === null || typeof content !== "string") {
    return null;
  }
  if (body.historyOrigin !== undefined && body.historyOrigin !== "pre-restore") return null;
  return {
    rootInput,
    pathInput,
    content,
    ...(body.historyOrigin === "pre-restore" ? { historyOrigin: body.historyOrigin } : {}),
  };
}

async function readFilesContentRoute(ctx: RouteContext, deps: UiHandlerDeps): Promise<RouteResult> {
  const rootInput = ctx.url.searchParams.get("root");
  const resolvedRoot = await resolveRequestRoot(ctx, deps, rootInput);
  return {
    status: 200,
    body: await readFilesContent(
      deps.store,
      rootInput,
      ctx.url.searchParams.get("path"),
      deps.redactor,
      resolvedRoot,
    ),
  };
}

function createPreRestoreCapture(
  deps: UiHandlerDeps,
  target: ResolvedTarget,
  correlationId: string | undefined,
): (content: string) => NonNullable<FilesContentWireResponse["localHistoryProtection"]> {
  return (content) =>
    captureEditorLocalHistorySafely({
      deps,
      realRoot: target.realRoot,
      relativePath: target.relativePath,
      absolutePath: target.path,
      content,
      origin: "pre-restore",
      correlationId,
    });
}

function captureNormalFileSave(
  deps: UiHandlerDeps,
  target: ResolvedTarget,
  fields: FilesWriteFields,
  correlationId: string | undefined,
): FilesContentWireResponse["localHistoryProtection"] {
  if (fields.historyOrigin !== undefined) return undefined;
  return captureEditorLocalHistorySafely({
    deps,
    realRoot: target.realRoot,
    relativePath: target.relativePath,
    absolutePath: target.path,
    content: fields.content,
    origin: "user-save",
    correlationId,
  });
}

type WriteFilesContentBodyFields =
  | {
      readonly ok: true;
      readonly baseVersion: EditorDocumentVersion | undefined;
      readonly expectedModifiedAt: number | undefined;
    }
  | { readonly ok: false; readonly result: RouteResult };

/**
 * Validates the optional baseVersion and expectedModifiedAt fields of a file-save request body.
 * KEIKO-0799: fails closed if either is present-but-malformed rather than silently coercing it
 * away, which would drop the caller's concurrency check without them knowing. Non-finite numbers
 * (NaN / +/-Infinity) for expectedModifiedAt are also rejected -- `typeof NaN === "number"` would
 * pass a typeof-only check while still skipping the downstream `Math.abs(...) > 1` gate in
 * assertNoWriteConflict.
 */
function parseWriteFilesContentBodyFields(
  body: Record<string, unknown>,
): WriteFilesContentBodyFields {
  let baseVersion: EditorDocumentVersion | undefined;
  if (body.baseVersion !== undefined) {
    const parsed = parseEditorDocumentVersion(body.baseVersion);
    if (!parsed.ok) {
      return {
        ok: false,
        result: {
          status: 400,
          body: errorBody("BAD_REQUEST", "baseVersion is not a valid version."),
        },
      };
    }
    baseVersion = parsed.value;
  }
  if (
    body.expectedModifiedAt !== undefined &&
    (typeof body.expectedModifiedAt !== "number" || !Number.isFinite(body.expectedModifiedAt))
  ) {
    return {
      ok: false,
      result: {
        status: 400,
        body: errorBody("BAD_REQUEST", "expectedModifiedAt is not a valid number."),
      },
    };
  }
  return {
    ok: true,
    baseVersion,
    expectedModifiedAt:
      typeof body.expectedModifiedAt === "number" ? body.expectedModifiedAt : undefined,
  };
}

async function writeFilesContentRoute(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const body = await readJsonObject(ctx.req, MAX_TEXT_PREVIEW_BYTES * 2 + 16_384);
  if (isRouteResult(body)) return body;
  const fields = readFilesWriteFields(body);
  if (fields === null) {
    const message = "root, path, and content are required for a file save request.";
    return { status: 400, body: errorBody("BAD_REQUEST", message) };
  }
  // Path-denial precedence: resolveInsideRoot must run (and, for a denied path, throw the
  // FilesError that runFilesHandler turns into 403 DENIED) before any body-field validation below
  // can return its own 4xx, so a denied path is reported as denied rather than as a bad request.
  const resolvedRoot = await resolveRequestRoot(ctx, deps, fields.rootInput);
  const target = await resolveInsideRoot(
    deps.store,
    fields.rootInput,
    fields.pathInput,
    deps.redactor,
    resolvedRoot,
  );
  const bodyFields = parseWriteFilesContentBodyFields(body);
  if (!bodyFields.ok) return bodyFields.result;
  const response = await writeResolvedFilesContent({
    target,
    content: fields.content,
    expectedModifiedAt: bodyFields.expectedModifiedAt,
    baseVersion: bodyFields.baseVersion,
    beforeWrite:
      fields.historyOrigin === "pre-restore"
        ? createPreRestoreCapture(deps, target, ctx.correlationId)
        : undefined,
    correlationId: ctx.correlationId,
  });
  notifyHostLspWorkspaceFileChanged(target.realRoot, target.path);
  // ADR-0141: a person's successful save is explicit activity and renews the browser session's
  // inactivity deadline; passive reads and polling never do, and the absolute deadline is unchanged.
  resolveAppSessionReadAuthority(deps, ctx.req);
  const localHistoryProtection = captureNormalFileSave(deps, target, fields, ctx.correlationId);
  return {
    status: 200,
    body: localHistoryProtection === undefined ? response : { ...response, localHistoryProtection },
  };
}

export async function handleFilesContent(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runFilesHandler(async () =>
    (ctx.req.method ?? "GET").toUpperCase() === "GET"
      ? readFilesContentRoute(ctx, deps)
      : writeFilesContentRoute(ctx, deps),
  );
}

// Bounded body for a mutation request: a path plus a few short fields, never file content.
const MAX_FILES_MUTATION_BODY_BYTES = 16_384;

export async function handleFilesCreate(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runFilesHandler(async () => {
    const body = await readJsonObject(ctx.req, MAX_FILES_MUTATION_BODY_BYTES);
    if (isRouteResult(body)) return body;
    const rootInput = typeof body.root === "string" ? body.root : null;
    const pathInput = typeof body.path === "string" ? body.path : null;
    const kind = body.kind === "file" || body.kind === "directory" ? body.kind : null;
    if (rootInput === null || pathInput === null || kind === null) {
      return {
        status: 400,
        body: errorBody(
          "BAD_REQUEST",
          "root, path, and kind ('file' or 'directory') are required to create an entry.",
        ),
      };
    }
    const resolvedRoot = await resolveRequestRoot(ctx, deps, rootInput);
    return {
      status: 201,
      body: await createFilesEntry({
        store: deps.store,
        rootInput,
        pathInput,
        kind,
        redactor: deps.redactor,
        resolvedRoot,
        correlationId: ctx.correlationId,
      }),
    };
  });
}

// Parse an optional `baseVersion` from a mutation body: undefined when absent, the parsed version when
// valid, or a 400 RouteResult when present-but-malformed (Issue 2.6).
function parseOptionalBaseVersion(
  body: Record<string, unknown>,
): { readonly version: EditorDocumentVersion | undefined } | RouteResult {
  if (body.baseVersion === undefined) return { version: undefined };
  const parsed = parseEditorDocumentVersion(body.baseVersion);
  if (!parsed.ok) {
    return { status: 400, body: errorBody("BAD_REQUEST", "baseVersion is not a valid version.") };
  }
  return { version: parsed.value };
}

// KEIKO-0179: maps one renamed breakpoint fileId (the exact source path, or a path inside a renamed
// directory) to its post-rename fileId. `undefined` means this fileId is unaffected by the rename.
function renamedBreakpointFileId(
  fileId: string,
  previousPath: string,
  nextPath: string,
): string | undefined {
  if (fileId === previousPath) return nextPath;
  if (fileId.startsWith(`${previousPath}/`))
    return `${nextPath}${fileId.slice(previousPath.length)}`;
  return undefined;
}

type DapDebugService = NonNullable<UiHandlerDeps["dapDebug"]>;

// KEIKO-0179: computes the affected-fileId pairs for a successful rename -- one entry per distinct
// fileId currently filed under the old path (the exact source path, or a path inside a renamed
// directory), never a blind string-prefix rewrite, so each destination fileId is validated on its
// own by whatever consumes the list.
function affectedRenamedFileIds(
  snapshot: Extract<ReturnType<DapDebugService["breakpoints"]["snapshot"]>, { readonly ok: true }>,
  previousPath: string,
  nextPath: string,
): readonly { readonly previousFileId: string; readonly nextFileId: string }[] {
  const seen = new Set<string>();
  const renames: { readonly previousFileId: string; readonly nextFileId: string }[] = [];
  for (const entry of snapshot.snapshot.breakpoints) {
    if (seen.has(entry.fileId)) continue;
    const nextFileId = renamedBreakpointFileId(entry.fileId, previousPath, nextPath);
    if (nextFileId === undefined) continue;
    seen.add(entry.fileId);
    renames.push({ previousFileId: entry.fileId, nextFileId });
  }
  return renames;
}

// KEIKO-0179 follow-up (Codex P1, twice-raised on PR #3141): fans out a successful rename to the DAP
// breakpoint store AND, when a debug session is live, the adapter itself -- both now live in
// dapDebugRoutes.ts's DapDebugRouteService.renameInstrumentation, the layer that already owns the
// reconciliation helpers a normal breakpoint mutation runs through. files.ts only computes which
// fileIds are affected and delegates once; it never re-keys the store or touches the adapter
// directly. Deliberately best-effort end to end: the filesystem rename already succeeded, so a
// store or adapter failure downstream must not turn a completed rename into an error response.
async function reKeyRenamedBreakpoints(
  deps: UiHandlerDeps,
  realRoot: string,
  previousPath: string,
  nextPath: string,
  requestCorrelationId: string | undefined,
): Promise<void> {
  const service = deps.dapDebug;
  if (service === undefined) return;
  const snapshot = service.breakpoints.snapshot(realRoot);
  if (!snapshot.ok) {
    // Codex review round 6 on PR #3141: an unavailable snapshot (corrupt record, transient
    // identity-inspection failure) used to skip the whole migration silently, bypassing the
    // service-side rejection diagnostic entirely. The rename still must not fail — but the skipped
    // migration has to be observable, mirroring the service's own redacted, body-free convention.
    // This runs detached from the rename response (never awaited by the caller), so it mints its
    // own id rather than reusing the request's — but `parentCorrelationId` (ADR-0173 D5 / g12)
    // still joins it back to the request that spawned it when that id is known.
    emitServerDiagnostic(service.diagnosticSink, {
      ...serverDiagnosticFromError({
        correlationId: `files-rename-${randomUUID()}`,
        operation: "files.rename.breakpoint-migration-skipped",
        source: "files.rename",
        error: new Error("BREAKPOINT_SNAPSHOT_UNAVAILABLE"),
        redact: () =>
          "Breakpoint migration for a rename was skipped: the instrumentation snapshot is " +
          "unavailable; breakpoints remain under the old path.",
      }),
      ...(requestCorrelationId === undefined ? {} : { parentCorrelationId: requestCorrelationId }),
    });
    return;
  }
  const renames = affectedRenamedFileIds(snapshot, previousPath, nextPath);
  if (renames.length > 0) await service.renameInstrumentation(realRoot, renames);
}

export async function handleFilesRename(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runFilesHandler(async () => {
    const body = await readJsonObject(ctx.req, MAX_FILES_MUTATION_BODY_BYTES);
    if (isRouteResult(body)) return body;
    const rootInput = typeof body.root === "string" ? body.root : null;
    const pathInput = typeof body.path === "string" ? body.path : null;
    const newPathInput = typeof body.newPath === "string" ? body.newPath : null;
    if (rootInput === null || pathInput === null || newPathInput === null) {
      return {
        status: 400,
        body: errorBody("BAD_REQUEST", "root, path, and newPath are required to rename an entry."),
      };
    }
    const resolvedRoot = await resolveRequestRoot(ctx, deps, rootInput);
    const baseVersion = parseOptionalBaseVersion(body);
    if (isRouteResult(baseVersion)) return baseVersion;
    const result = await renameFilesEntry({
      store: deps.store,
      rootInput,
      pathInput,
      newPathInput,
      baseVersion: baseVersion.version,
      redactor: deps.redactor,
      resolvedRoot,
      correlationId: ctx.correlationId,
    });
    if (result.previousPath !== undefined) {
      // Deliberately NOT awaited (Codex P1 on PR #3141): the synchronous prefix — computing the
      // affected fileIds, the store re-key commits, rejection diagnostics, and the sessionless
      // browser publish — runs to completion before this expression yields, so the response body
      // and any immediately-following instrumentation read already see the migrated store. Only the
      // per-file adapter round-trips (3s deadline each) continue in the background; awaiting them
      // could hold this response for minutes on a directory rename against an unavailable adapter,
      // turning a long-completed filesystem rename into a UI timeout. renameInstrumentation's
      // contract is that it never rejects (failures degrade to redacted diagnostics), so nothing is
      // silently lost by detaching.
      void reKeyRenamedBreakpoints(
        deps,
        resolvedRoot.realRoot,
        result.previousPath,
        result.path,
        ctx.correlationId,
      );
      // KEIKO-0675: Local History reKey so a renamed file's history surfaces under the new name
      // instead of silently disappearing. Fail-safe: reKeyEditorLocalHistorySafely never rejects
      // (a failure downgrades to a body-free diagnostic and 0 rewritten entries). The rewritten
      // count is not re-captured here (#2906 review, comment 3863185711): reKeyEditorLocalHistorySafely
      // is the only caller that knows whether the store call actually threw, so it OWNS emitting the
      // body-free activity-log line (outcome + rewrittenCount, correlated to this request) itself —
      // capturing the return value again here would either duplicate that line or, worse, be unable
      // to tell "nothing to rewrite" apart from "the reKey failed and was swallowed" (both return 0).
      reKeyEditorLocalHistorySafely({
        deps,
        realRoot: resolvedRoot.realRoot,
        previousRelativePath: result.previousPath,
        nextRelativePath: result.path,
        correlationId: ctx.correlationId,
      });
    }
    return { status: 200, body: result };
  });
}

export async function handleFilesDelete(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runFilesHandler(async () => {
    const body = await readJsonObject(ctx.req, MAX_FILES_MUTATION_BODY_BYTES);
    if (isRouteResult(body)) return body;
    const rootInput = typeof body.root === "string" ? body.root : null;
    const pathInput = typeof body.path === "string" ? body.path : null;
    if (rootInput === null || pathInput === null) {
      return {
        status: 400,
        body: errorBody("BAD_REQUEST", "root and path are required to delete an entry."),
      };
    }
    const resolvedRoot = await resolveRequestRoot(ctx, deps, rootInput);
    const baseVersion = parseOptionalBaseVersion(body);
    if (isRouteResult(baseVersion)) return baseVersion;
    return {
      status: 200,
      body: await deleteFilesEntry({
        store: deps.store,
        rootInput,
        pathInput,
        baseVersion: baseVersion.version,
        redactor: deps.redactor,
        resolvedRoot,
        correlationId: ctx.correlationId,
      }),
    };
  });
}

export async function handleFilesCopy(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runFilesHandler(async () => {
    const body = await readJsonObject(ctx.req, MAX_FILES_MUTATION_BODY_BYTES);
    if (isRouteResult(body)) return body;
    const rootInput = typeof body.root === "string" ? body.root : null;
    const sourcePathInput = typeof body.sourcePath === "string" ? body.sourcePath : null;
    const destPathInput = typeof body.destPath === "string" ? body.destPath : null;
    if (rootInput === null || sourcePathInput === null || destPathInput === null) {
      return {
        status: 400,
        body: errorBody(
          "BAD_REQUEST",
          "root, sourcePath, and destPath are required to copy an entry.",
        ),
      };
    }
    const resolvedRoot = await resolveRequestRoot(ctx, deps, rootInput);
    return {
      status: 201,
      body: await copyFilesEntry({
        store: deps.store,
        rootInput,
        sourcePathInput,
        destPathInput,
        redactor: deps.redactor,
        resolvedRoot,
        correlationId: ctx.correlationId,
      }),
    };
  });
}
