// Git-history adapter (Epic #177, Issue #180). Reads `.git/HEAD` and `.git/logs/HEAD` directly
// via the WorkspaceFs port — never spawns `git` and never imports `child_process`. The shared
// always-on deny list refuses `.git`; this adapter is the SOLE legitimate consumer of those paths.
// It authorizes the canonical `<workspace>/.git` base, an allowed contained pointer target, or an
// exact external `.git/worktrees/<name>` gitdir (absolute, or the relative form Git writes with
// `worktree.useRelativePaths`) whose backpointer names the workspace `.git` back. Reads stay
// constrained to HEAD and logs/HEAD, with
// a size cap and redaction. This adapter stays repo-level; grounded chat adds per-file evidence in
// the server layer where spawning bounded `git log` commands is already governed.
// Stays within ADR-0019 rule 3b: imports only @oscharko-dev/keiko-contracts, sibling workspace
// modules, and Node stdlib (node:crypto). Limitation: unavailable when scope.relativePaths is
// non-empty because git-history is a repo-level signal that cannot meaningfully scope to a
// sub-folder.

import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { isLocalAbsolutePath } from "@oscharko-dev/keiko-contracts/text-safety";
import type { EvidenceAtom, RetrievalQuery } from "@oscharko-dev/keiko-contracts/connected-context";
import { redact } from "@oscharko-dev/keiko-security";
import type { WorkspaceDescriptorReadCompleteness, WorkspaceFs } from "./fs.js";
import { resolveWithinWorkspace } from "./paths.js";
import {
  assertContainedRealPath,
  containedRealPathInfo,
  isCanonicalAllowedContainedPath,
  resolveExistingAllowedWorkspaceRealRoot,
} from "./realpath.js";
import { buildAtom } from "./repoSearchScan.js";
import type { SearchLimits, SearchScope } from "./repoSearch.js";
import type { StructuralAdapter, StructuralAdapterDeps } from "./structuralAdapters.js";
import { parseGitCoreIgnoreCase } from "./pathCase.js";

function queryFingerprint(query: RetrievalQuery): string {
  const canonical = JSON.stringify({ kind: query.kind, text: query.text });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

const GIT_DIR_PREFIX = "gitdir:";
const HEAD_MAX_BYTES = 256;
const GIT_POINTER_MAX_BYTES = 4096;
const REFLOG_MAX_BYTES = 1_048_576;
const REFLOG_MAX_LINES = 10_000;
// A repository's own Git config is small; a larger file is not read, so an oversized or hostile
// config can only leave the platform default in force.
const GIT_CONFIG_MAX_BYTES = 65_536;

interface AuthorizedGitMetadataBase {
  readonly path: string;
}

interface CanonicalWorkspaceGitLocation {
  readonly dotGit: string;
  readonly workspaceRoot: string;
}

const AUTHORIZED_GIT_METADATA_FILES = new Set(["HEAD", "gitdir", "logs/HEAD"]);

function normalizedPath(path: string): string {
  return normalize(path).replaceAll("\\", "/");
}

function sameCanonicalPath(left: string, right: string): boolean {
  return normalizedPath(left) === normalizedPath(right);
}

function isCanonicalWorktreeGitdir(candidate: string): boolean {
  if (!isAbsolute(candidate) || candidate.includes("\u0000")) return false;
  const segments = normalizedPath(candidate)
    .split("/")
    .filter((segment) => segment.length > 0);
  return (
    segments.length >= 3 &&
    segments.at(-3) === ".git" &&
    segments.at(-2) === "worktrees" &&
    (segments.at(-1)?.length ?? 0) > 0
  );
}

function worktreeRepositoryRoot(candidate: string): string {
  return dirname(dirname(dirname(candidate)));
}

function containsParentTraversal(candidate: string): boolean {
  return candidate.split(/[\\/]+/).includes("..");
}

function readGuardedContainedRaw(
  fs: WorkspaceFs,
  base: string,
  relativePath: string,
  maxBytes: number,
  completeness: WorkspaceDescriptorReadCompleteness,
): string | undefined {
  const read = fs.readFileUtf8WithinRootSameDescriptor;
  if (read === undefined) return undefined;
  try {
    const absolutePath = resolveWithinWorkspace(base, relativePath);
    return read.call(fs, base, absolutePath, maxBytes, "reject", completeness).rawText;
  } catch {
    return undefined;
  }
}

function readGuardedGitMetadata(
  fs: WorkspaceFs,
  base: AuthorizedGitMetadataBase,
  relativePath: string,
  maxBytes: number,
  completeness: WorkspaceDescriptorReadCompleteness,
): string | undefined {
  const normalizedRelative = relativePath.replaceAll("\\", "/");
  if (!AUTHORIZED_GIT_METADATA_FILES.has(normalizedRelative)) return undefined;
  const raw = readGuardedContainedRaw(fs, base.path, normalizedRelative, maxBytes, completeness);
  return raw === undefined ? undefined : redact(raw);
}

function canonicalWorkspaceDotGit(
  fs: WorkspaceFs,
  workspaceRoot: string,
): CanonicalWorkspaceGitLocation | undefined {
  try {
    const canonicalRoot = resolveExistingAllowedWorkspaceRealRoot(fs, workspaceRoot);
    const requested = resolveWithinWorkspace(workspaceRoot, ".git");
    const canonical = assertContainedRealPath(fs, canonicalRoot, requested, ".git metadata base");
    const expected = resolveWithinWorkspace(canonicalRoot, ".git");
    return sameCanonicalPath(canonical, expected)
      ? { dotGit: canonical, workspaceRoot: canonicalRoot }
      : undefined;
  } catch {
    return undefined;
  }
}

// Git (>= 2.48 with `worktree.useRelativePaths`) may write both worktree pointers relative: the
// `.git` file relative to the worktree root and the admin `gitdir` backpointer relative to the
// admin directory. Only a leading run of `..` segments is accepted, so a pointer can never step back
// out after naming its real path components (the `<gitdir>/../../../victim` class stays refused).
function leadingParentRelativePath(base: string, target: string): string | undefined {
  if (isAbsolute(target)) return undefined;
  const segments = target.split(/[\\/]+/u).filter((segment) => segment.length > 0);
  const firstNamed = segments.findIndex((segment) => segment !== "..");
  if (firstNamed <= 0) return undefined;
  const named = segments.slice(firstNamed);
  if (named.some((segment) => segment === ".." || segment === ".")) return undefined;
  return normalize(join(base, ...segments));
}

function singlePointerPath(raw: string, relativeBase: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || /[\r\n]/u.test(trimmed) || trimmed.includes("\u0000")) {
    return undefined;
  }
  if (!isAbsolute(trimmed)) return leadingParentRelativePath(relativeBase, trimmed);
  return isLocalAbsolutePath(trimmed) ? normalize(trimmed) : undefined;
}

// The backpointer names the workspace `.git` when it is spelled exactly like it, or when the
// filesystem resolves it to the same canonical file. The second form covers what a
// case-insensitive volume treats as one path (a case-only rename of the worktree directory, a
// lower-case drive letter) without assuming case-insensitivity: a spelling the volume does not
// resolve to that file still fails closed.
function backpointerNamesDotGit(fs: WorkspaceFs, target: string, canonicalDotGit: string): boolean {
  if (sameCanonicalPath(target, canonicalDotGit)) return true;
  try {
    return sameCanonicalPath(fs.realPath(target), canonicalDotGit);
  } catch (error) {
    // A target the filesystem cannot resolve names no `.git` file; any other fault propagates.
    if (isUnresolvablePathError(error)) return false;
    throw error;
  }
}

const UNRESOLVABLE_PATH_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ENOTDIR",
  "ELOOP",
  "ENAMETOOLONG",
  "EINVAL",
]);

function isUnresolvablePathError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    UNRESOLVABLE_PATH_CODES.has(error.code)
  );
}

function hasReciprocalWorktreePointer(
  fs: WorkspaceFs,
  base: AuthorizedGitMetadataBase,
  workspaceRoot: string,
  canonicalDotGit: string,
): boolean {
  const raw = readGuardedContainedRaw(fs, base.path, "gitdir", GIT_POINTER_MAX_BYTES, "complete");
  if (raw === undefined) return false;
  const target = singlePointerPath(raw, base.path);
  if (target === undefined) return false;
  const lexicalDotGit = resolveWithinWorkspace(workspaceRoot, ".git");
  return (
    sameCanonicalPath(target, lexicalDotGit) || backpointerNamesDotGit(fs, target, canonicalDotGit)
  );
}

function authorizeWorktreeGitdir(
  fs: WorkspaceFs,
  candidate: string,
  workspaceRoot: string,
  canonicalDotGit: string,
): AuthorizedGitMetadataBase | undefined {
  try {
    const requested = normalize(candidate);
    if (!isCanonicalWorktreeGitdir(requested)) return undefined;
    const repositoryRoot = worktreeRepositoryRoot(requested);
    const canonicalRepositoryRoot = resolveExistingAllowedWorkspaceRealRoot(fs, repositoryRoot);
    const expected = resolveWithinWorkspace(
      canonicalRepositoryRoot,
      `.git/worktrees/${basename(requested)}`,
    );
    const canonical = fs.realPath(requested);
    if (!sameCanonicalPath(canonical, expected)) return undefined;
    const contained = assertContainedRealPath(
      fs,
      canonicalRepositoryRoot,
      canonical,
      ".git/worktrees metadata base",
    );
    if (!sameCanonicalPath(contained, canonical)) return undefined;
    const stat = fs.stat(canonical);
    if (!stat.isDirectory || stat.isSymbolicLink) return undefined;
    const base = { path: canonical };
    return hasReciprocalWorktreePointer(fs, base, workspaceRoot, canonicalDotGit)
      ? base
      : undefined;
  } catch {
    return undefined;
  }
}

function authorizeContainedGitdir(
  fs: WorkspaceFs,
  workspaceRoot: string,
  candidate: string,
): AuthorizedGitMetadataBase | undefined {
  try {
    const requested = resolveWithinWorkspace(workspaceRoot, candidate);
    const requestedRelative = relative(normalize(workspaceRoot), requested).replaceAll("\\", "/");
    if (requestedRelative.length === 0) return undefined;
    const contained = containedRealPathInfo(fs, workspaceRoot, requested);
    if (!isCanonicalAllowedContainedPath(contained, workspaceRoot, requestedRelative)) {
      return undefined;
    }
    const stat = fs.stat(contained.path);
    return stat.isDirectory && !stat.isSymbolicLink ? { path: contained.path } : undefined;
  } catch {
    return undefined;
  }
}

function statOrUndefined(
  fs: WorkspaceFs,
  abs: string,
):
  | {
      size: number;
      isFile: boolean;
      isDirectory: boolean;
      isSymbolicLink: boolean;
      hardLinkCount?: number | undefined;
    }
  | undefined {
  try {
    const stat = fs.stat(abs);
    return {
      size: stat.size,
      isFile: stat.isFile,
      isDirectory: stat.isDirectory,
      isSymbolicLink: stat.isSymbolicLink,
      hardLinkCount: stat.hardLinkCount,
    };
  } catch {
    return undefined;
  }
}

function readWorktreePointerTarget(
  fs: WorkspaceFs,
  workspaceRoot: string,
  dotGit: string,
): string | undefined {
  const raw = readGuardedContainedRaw(
    fs,
    workspaceRoot,
    relative(workspaceRoot, dotGit),
    GIT_POINTER_MAX_BYTES,
    "complete",
  );
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed.startsWith(GIT_DIR_PREFIX)) {
    return undefined;
  }
  const target = trimmed.slice(GIT_DIR_PREFIX.length).trim();
  if (target.length === 0 || target.includes("\n")) {
    return undefined;
  }
  return target;
}

// An external linked-worktree admin directory: a local absolute pointer without any `..`, or a
// relative pointer resolved against the CANONICAL worktree root (the directory Git resolves it
// against). A network (UNC) or device pointer is refused before any filesystem call resolves it.
function externalWorktreeCandidate(
  location: CanonicalWorkspaceGitLocation,
  target: string,
): string | undefined {
  if (!isAbsolute(target)) return leadingParentRelativePath(location.workspaceRoot, target);
  return isLocalAbsolutePath(target) && !containsParentTraversal(target)
    ? normalize(target)
    : undefined;
}

function resolvePointedGitdir(
  fs: WorkspaceFs,
  root: string,
  location: CanonicalWorkspaceGitLocation,
  target: string,
): AuthorizedGitMetadataBase | undefined {
  const candidate = pointedGitdirCandidate(root, target);
  const contained =
    candidate === undefined ? undefined : authorizeContainedGitdir(fs, root, candidate);
  if (contained !== undefined) return contained;
  const external = externalWorktreeCandidate(location, target);
  return external === undefined
    ? undefined
    : authorizeWorktreeGitdir(fs, external, root, location.dotGit);
}

function pointedGitdirCandidate(root: string, target: string): string | undefined {
  try {
    return isAbsolute(target) ? normalize(target) : resolveWithinWorkspace(root, target);
  } catch {
    return undefined;
  }
}

function isAsciiDigitCode(code: number): boolean {
  return code >= 48 && code <= 57;
}

// Scan forward from `start` while characters are ASCII digits; returns the exclusive end index
// of the digit run (equal to `start` when `line.charAt(start)` is not itself a digit).
function scanDigitRunEnd(line: string, start: number): number {
  let j = start;
  const len = line.length;
  while (j < len && isAsciiDigitCode(line.codePointAt(j) ?? 0)) {
    j += 1;
  }
  return j;
}

// A candidate timestamp is a run of exactly 10 digits that is not immediately preceded by '<'
// (which would indicate it is part of an email address like `<user@1234567890.example>`).
function isUnprefixedTenDigitRun(line: string, start: number, end: number): boolean {
  if (end - start !== 10) {
    return false;
  }
  const prev = start === 0 ? "" : line.charAt(start - 1);
  return prev !== "<";
}

// Find the first 10-digit run that is not preceded by '<'. Avoids regex backtracking.
function firstUnixTimestamp(line: string): number | undefined {
  let i = 0;
  const len = line.length;
  while (i < len) {
    if (!isAsciiDigitCode(line.codePointAt(i) ?? 0)) {
      i += 1;
      continue;
    }
    const end = scanDigitRunEnd(line, i);
    if (isUnprefixedTenDigitRun(line, i, end)) {
      return Number.parseInt(line.slice(i, end), 10);
    }
    i = end;
  }
  return undefined;
}

function extractTimestamps(reflog: string): readonly number[] {
  const out: number[] = [];
  let lineCount = 0;
  for (const line of reflog.split("\n")) {
    if (lineCount >= REFLOG_MAX_LINES) {
      break;
    }
    lineCount += 1;
    if (line.length === 0) {
      continue;
    }
    const ts = firstUnixTimestamp(line);
    if (ts !== undefined) {
      out.push(ts);
    }
  }
  return out;
}

function gitHeadAtom(scope: SearchScope, fingerprint: string, nowMs: number): EvidenceAtom {
  return buildAtom({
    scopeId: scope.scopeId,
    scopePath: ".git/HEAD",
    lineRange: undefined,
    provenanceKind: "git-history",
    tool: "git-reflog",
    queryFingerprint: fingerprint,
    score: 1.0,
    emittedAtMs: nowMs,
  });
}

function standardGitdir(fs: WorkspaceFs, dotGit: string): AuthorizedGitMetadataBase | undefined {
  const stat = statOrUndefined(fs, dotGit);
  if (stat?.isDirectory !== true || stat.isSymbolicLink) return undefined;
  return { path: dotGit };
}

function pointedGitdir(
  fs: WorkspaceFs,
  root: string,
  location: CanonicalWorkspaceGitLocation,
): AuthorizedGitMetadataBase | undefined {
  const { dotGit, workspaceRoot } = location;
  const stat = statOrUndefined(fs, dotGit);
  if (stat?.isFile !== true || stat.isSymbolicLink) return undefined;
  const target = readWorktreePointerTarget(fs, workspaceRoot, dotGit);
  if (target === undefined) return undefined;
  return resolvePointedGitdir(fs, root, location, target);
}

// Resolve the gitdir root: for a plain repo it is `workspace.root/.git/`; for a worktree
// it is the path pointed at by the `.git` pointer file. Returns undefined when unavailable.
// Strategy: check whether HEAD lives directly at `.git/HEAD` first (covers the normal case AND
// the memFs directory simulation where only child keys are recorded); fall back to treating
// `.git` as a worktree-pointer file only when that leaf check fails.
function resolveGitdirSync(fs: WorkspaceFs, root: string): AuthorizedGitMetadataBase | undefined {
  const location = canonicalWorkspaceDotGit(fs, root);
  return location === undefined
    ? undefined
    : (standardGitdir(fs, location.dotGit) ?? pointedGitdir(fs, root, location));
}

export function resolveGitdir(
  fs: WorkspaceFs,
  root: string,
): Promise<AuthorizedGitMetadataBase | undefined> {
  return Promise.resolve(resolveGitdirSync(fs, root));
}

// A linked worktree's gitdir (`<repo>/.git/worktrees/<name>`) shares the repository's config in
// its common directory, which authorizeWorktreeGitdir already proved is `<repo>/.git`.
function gitConfigBase(gitdir: AuthorizedGitMetadataBase): string {
  return isCanonicalWorktreeGitdir(gitdir.path) ? dirname(dirname(gitdir.path)) : gitdir.path;
}

// Git's own `is_git_directory` test: a real directory that holds `HEAD`, `objects` and `refs`.
function looksLikeGitDirectory(fs: WorkspaceFs, dir: string): boolean {
  const head = statOrUndefined(fs, join(dir, "HEAD"));
  const objects = statOrUndefined(fs, join(dir, "objects"));
  const refs = statOrUndefined(fs, join(dir, "refs"));
  return head?.isFile === true && objects?.isDirectory === true && refs?.isDirectory === true;
}

// The directory a plain `gitdir: <path>` pointer names, as Git reads it: an absolute local path, or
// a path relative to the folder that holds the `.git` file; undefined for anything else.
function pointerFileTarget(
  fs: WorkspaceFs,
  location: CanonicalWorkspaceGitLocation,
): string | undefined {
  const stat = statOrUndefined(fs, location.dotGit);
  if (stat?.isFile !== true || stat.isSymbolicLink) return undefined;
  const target = readWorktreePointerTarget(fs, location.workspaceRoot, location.dotGit);
  if (target === undefined || target.includes("\u0000")) return undefined;
  if (!isAbsolute(target)) return resolve(location.workspaceRoot, target);
  return isLocalAbsolutePath(target) ? normalize(target) : undefined;
}

// Its metadata is read for the existence of fixed state entries only (never content), and only
// when the pointer names a real Git directory.
function pointerFileGitdir(
  fs: WorkspaceFs,
  location: CanonicalWorkspaceGitLocation,
): AuthorizedGitMetadataBase | undefined {
  const target = pointerFileTarget(fs, location);
  if (target === undefined) return undefined;
  try {
    const canonical = fs.realPath(target);
    const resolved = statOrUndefined(fs, canonical);
    if (resolved?.isDirectory !== true || resolved.isSymbolicLink) return undefined;
    return looksLikeGitDirectory(fs, canonical) ? { path: canonical } : undefined;
  } catch (error) {
    // A pointer the filesystem cannot resolve names no Git directory; any other fault propagates,
    // so an unreadable state is never taken for "no operation in progress".
    if (isUnresolvablePathError(error)) return undefined;
    throw error;
  }
}

/**
 * The git directory whose per-worktree state (`MERGE_HEAD`, `rebase-merge`, ...) belongs to this
 * workspace: the authorized `.git` folder, a contained or linked-worktree pointer, and otherwise a
 * `.git` file that points at a real Git directory elsewhere (a submodule's `.git/modules/<name>`
 * folder, or a `git init --separate-git-dir` repository). `undefined` only when none can be read.
 */
export function resolveGitStateDirectory(
  fs: WorkspaceFs,
  root: string,
): AuthorizedGitMetadataBase | undefined {
  const authorized = resolveGitdirSync(fs, root);
  if (authorized !== undefined) return authorized;
  const location = canonicalWorkspaceDotGit(fs, root);
  return location === undefined ? undefined : pointerFileGitdir(fs, location);
}

/**
 * The repository's explicit `core.ignorecase` (#4436), or `undefined` when the workspace is no
 * Git repository, its config is unreadable or oversized, or it states no value. The config text
 * is parsed in memory and never retained, returned or logged: it can carry remote credentials.
 */
// Every step below already settles an unreadable or unauthorized location as `undefined`.
export function readGitCoreIgnoreCase(fs: WorkspaceFs, root: string): boolean | undefined {
  const gitdir = resolveGitdirSync(fs, root);
  if (gitdir === undefined) return undefined;
  const raw = readGuardedContainedRaw(
    fs,
    gitConfigBase(gitdir),
    "config",
    GIT_CONFIG_MAX_BYTES,
    "complete",
  );
  return raw === undefined ? undefined : parseGitCoreIgnoreCase(raw);
}

async function isAvailableForScope(scope: SearchScope, fs: WorkspaceFs): Promise<boolean> {
  // Finding 8: git-history is a repo-level signal; sub-folder scoping is meaningless and
  // would require reading outside the user-selected boundary.
  if (scope.relativePaths.length > 0) {
    return false;
  }
  const root = scope.workspace.root;
  const gitdir = await resolveGitdir(fs, root);
  if (gitdir === undefined) {
    return false;
  }
  // HEAD must exist inside the resolved gitdir.
  return readGuardedGitMetadata(fs, gitdir, "HEAD", HEAD_MAX_BYTES, "complete") !== undefined;
}

export const gitHistoryAdapter: StructuralAdapter = {
  name: "git-history",
  isAvailable: async (scope: SearchScope, fs: WorkspaceFs): Promise<boolean> => {
    try {
      return await isAvailableForScope(scope, fs);
    } catch {
      return false;
    }
  },
  lookup: async (
    scope: SearchScope,
    query: RetrievalQuery,
    _limits: SearchLimits,
    fs: WorkspaceFs,
    deps?: StructuralAdapterDeps,
  ): Promise<readonly EvidenceAtom[]> => {
    const nowMs = deps?.nowMs ?? Date.now;
    // Finding 8: early-out when scope has sub-paths (matches isAvailable contract).
    if (scope.relativePaths.length > 0) {
      return [];
    }
    const root = scope.workspace.root;
    // Finding 7: resolve the real gitdir so worktree-pointer layouts work end-to-end.
    const gitdir = await resolveGitdir(fs, root);
    if (gitdir === undefined) {
      return [];
    }
    const head = readGuardedGitMetadata(fs, gitdir, "HEAD", HEAD_MAX_BYTES, "complete");
    if (head === undefined) {
      return [];
    }
    const reflog = readGuardedGitMetadata(fs, gitdir, "logs/HEAD", REFLOG_MAX_BYTES, "prefix");
    if (reflog === undefined || reflog.length === 0) {
      return [];
    }
    const timestamps = extractTimestamps(reflog);
    if (timestamps.length === 0) {
      return [];
    }
    return [gitHeadAtom(scope, queryFingerprint(query), nowMs())];
  },
};
