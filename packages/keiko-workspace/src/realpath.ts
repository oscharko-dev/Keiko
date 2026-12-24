// PURE-at-the-port symlink containment. After lexical resolveWithinWorkspace has proven a path is
// lexically inside the root, this gate defends against the symlink class of escape: a path whose
// real (symlink-followed) location is outside the root, or a not-yet-existing create target whose
// nearest existing parent escapes via a symlink. Every filesystem touch goes through the injected
// WorkspaceFs port (realPath only) so the logic stays testable with an in-memory fake and all real
// IO is auditable in one place (ADR-0005 D2, ADR-0006 D2). The read path (discovery.ts) and the
// write/cwd paths (tools/patch.ts, tools/exec.ts) share this single primitive — no duplicated logic.

import { memoizeByStringKey } from "./boundedMemo.js";
import { dirname, isAbsolute, resolve, win32 } from "node:path";
import {
  type WorkspaceEntryAvailability,
  workspaceEntryAvailabilityFailure,
} from "./entryAvailability.js";
import { forwardWorkspaceFs, type WorkspaceFs } from "./fs.js";
import { ownedRootWorkspaceFs, ownedWorkspaceRootAuthority } from "./ownedRootLookup.js";
import { preserveOwnedRootAuthority } from "./ownedRootPreserve.js";
import { isDenied } from "./ignore.js";
import { isWithinWorkspace } from "./paths.js";
import { PathDeniedError, PathEscapeError } from "./errors.js";
import { StructuralExecutionStoppedError } from "./structuralExecution.js";
import type { WorkspaceInfo } from "./types.js";

/**
 * The filesystem port a consumer should resolve paths through for this workspace: the owned-root
 * port the prover bound to a Keiko-owned root's WorkspaceInfo, or `fallback` for an ordinary root.
 * A managed task worktree lives below the state directory's always-denied `.keiko` segment; a lane
 * that resolves its cwd through `fallback` re-admits that root under the user-workspace rules and
 * refuses it before anything runs. This gives such a lane the port the root's own authority
 * resolved, without every intermediate signature having to carry it.
 */
export function boundWorkspaceFs(workspace: WorkspaceInfo, fallback: WorkspaceFs): WorkspaceFs {
  return ownedRootWorkspaceFs(workspace) ?? fallback;
}

const DENIED_WORKSPACE_ROOT_REQUEST = "[denied-workspace-root]";

// Walks up from `absolutePath` to the nearest ancestor that exists on disk and returns its real
// path. A create target does not exist yet, so we must realpath the deepest existing parent to
// catch a symlinked parent directory (e.g. `link/evil` where `link` -> /outside). Bounded by the
// path depth; terminates at the filesystem root where dirname is a fixpoint.
function realNearestExisting(fs: WorkspaceFs, absolutePath: string): string {
  let current = absolutePath;
  for (;;) {
    try {
      return fs.realPath(current);
    } catch (error) {
      if (error instanceof StructuralExecutionStoppedError) throw error;
      const parent = dirname(current);
      if (parent === current) {
        return absolutePath; // reached the root with nothing resolvable; lexical check stands
      }
      current = parent;
    }
  }
}

function toRelative(root: string, absolutePath: string): string {
  return absolutePath.slice(root.length).replace(/^[/\\]/, "");
}

// A walk asks both questions below about the same few roots once per entry. Both are pure in the
// path and the platform, so the answer is kept; only the classification is, never a resolved path.
const ROOT_MEMO_MAX_ENTRIES = 256;
function memoizeByRootPath<V>(compute: (path: string) => V): (path: string) => V {
  const memo = memoizeByStringKey(ROOT_MEMO_MAX_ENTRIES, (key) =>
    compute(key.slice(key.indexOf("\u0000") + 1)),
  );
  return (path) => memo(`${process.platform}\u0000${path}`);
}

const deniedLocusSuffixes = memoizeByRootPath(computeDeniedLocusSuffixes);
const deniedWorkspaceRootPath = memoizeByRootPath(computeDeniedWorkspaceRootPath);

function computeDeniedLocusSuffixes(path: string): ReadonlySet<string> {
  const segments = absolutePathSegments(path);
  const loci = new Set<string>();
  for (const [index, segment] of segments.entries()) {
    if (isDenied(segment)) loci.add(segments.slice(index).join("/"));
  }
  return loci;
}

function absolutePathSegments(path: string): readonly string[] {
  const normalized = normalizedAbsolutePath(path);
  return (windowsPathShape(path) ? normalized.replaceAll("\\", "/") : normalized)
    .split("/")
    .filter((segment) => segment.length > 0);
}

function deniedSegmentIndexes(segments: readonly string[]): readonly number[] {
  const indexes: number[] = [];
  for (const [index, segment] of segments.entries()) {
    if (isDenied(segment)) indexes.push(index);
  }
  return indexes;
}

// The agent tools that create real, deliberately-worked-in git worktrees under their own state
// directory. The deny list keeps those state directories out of content discovery, which is right —
// they hold prompts, transcripts and caches — but a worktree below one is an ordinary checkout the
// operator chose to work in, and refusing it makes every workspace feature unusable there.
//
// #3390: this named `.codex` alone. Claude Code lays its worktrees out identically under
// `.claude/worktrees/<task>/`, and this repository's own agent contract names `claude/…` branches,
// so an agent or a person working in one was refused before anything was read.
const AGENT_WORKTREE_TOOL_DIRECTORIES: ReadonlySet<string> = new Set([".codex", ".claude"]);

// Deliberately as narrow as it has always been: EXACTLY one denied segment, which must itself be an
// agent tool directory, immediately followed by `worktrees/<name>` with content below it. Anything
// else — a second denied segment, a different tool directory, a different layout — stays refused.
function isAllowedAgentWorktreeRoot(
  segments: readonly string[],
  deniedIndexes: readonly number[],
): boolean {
  if (deniedIndexes.length !== 1) return false;
  const deniedIndex = deniedIndexes[0];
  if (deniedIndex === undefined) return false;
  const toolDirectory = segments[deniedIndex]?.toLowerCase();
  return (
    toolDirectory !== undefined &&
    AGENT_WORKTREE_TOOL_DIRECTORIES.has(toolDirectory) &&
    segments[deniedIndex + 1]?.toLowerCase() === "worktrees" &&
    segments.length > deniedIndex + 2
  );
}

function computeDeniedWorkspaceRootPath(path: string): boolean {
  const segments = absolutePathSegments(path);
  const deniedIndexes = deniedSegmentIndexes(segments);
  return deniedIndexes.length > 0 && !isAllowedAgentWorktreeRoot(segments, deniedIndexes);
}

function windowsPathShape(path: string): boolean {
  return win32.isAbsolute(path) && (process.platform === "win32" || !isAbsolute(path));
}

function normalizedAbsolutePath(path: string): string {
  // Case and Unicode-normalisation semantics belong to the mounted volume, not the host OS. A
  // case-sensitive NTFS directory or a POSIX network/FUSE volume mounted on macOS can preserve
  // names the default host filesystem would merge. Keep every component spelling so an uncertain
  // identity fails closed; only the Windows drive designator is case-insensitive by definition.
  // `resolve`/`win32.resolve` still remove dot segments and redundant trailing separators linearly.
  if (!windowsPathShape(path)) return resolve(path);
  const normalized = win32.resolve(path);
  return /^[A-Za-z]:/u.test(normalized)
    ? `${normalized.slice(0, 2).toUpperCase()}${normalized.slice(2)}`
    : normalized;
}

function isKnownPlatformRootAlias(realRoot: string, lexicalRoot: string): boolean {
  if (process.platform !== "darwin") return false;
  const real = normalizedAbsolutePath(realRoot);
  const lexical = normalizedAbsolutePath(lexicalRoot);
  return ["/etc", "/tmp", "/var"].some(
    (prefix) =>
      (lexical === prefix || lexical.startsWith(`${prefix}/`)) && real === `/private${lexical}`,
  );
}

// A workspace root can hide a protected location when only paths below the root are checked (for
// example, "docs" -> ".aws"). Comparing only the denied segment identity is insufficient: one
// `.codex` worktree could otherwise redirect to a separate `.codex` store. Direct denied roots are
// classified separately during root admission; this predicate owns relocation identity only.
export function realRootIsDeniedViaSymlink(realRoot: string, lexicalRoot: string): boolean {
  if (!validAbsoluteRoot(realRoot) || !validAbsoluteRoot(lexicalRoot)) return true;
  const lexicalDeniedLoci = deniedLocusSuffixes(lexicalRoot);
  const realDeniedLoci = deniedLocusSuffixes(realRoot);
  for (const realDeniedLocus of realDeniedLoci) {
    if (!lexicalDeniedLoci.has(realDeniedLocus)) return true;
  }
  if (lexicalDeniedLoci.size === 0 && realDeniedLoci.size === 0) return false;
  return (
    normalizedAbsolutePath(realRoot) !== normalizedAbsolutePath(lexicalRoot) &&
    !isKnownPlatformRootAlias(realRoot, lexicalRoot)
  );
}

function validAbsoluteRoot(root: string): boolean {
  return (
    root.length > 0 && !root.includes("\u0000") && (isAbsolute(root) || win32.isAbsolute(root))
  );
}

function throwDeniedWorkspaceRoot(): never {
  throw new PathDeniedError("refusing a denied workspace root", DENIED_WORKSPACE_ROOT_REQUEST);
}

export function workspaceFsBoundToCanonicalRoot(
  fs: WorkspaceFs,
  canonicalRoot: string,
): WorkspaceFs {
  const bound = forwardWorkspaceFs(fs, (root): string =>
    root === canonicalRoot ? canonicalRoot : fs.realPath(root),
  );
  return ownedWorkspaceRootAuthority(fs) === canonicalRoot
    ? preserveOwnedRootAuthority(fs, bound)
    : bound;
}

// A search names one root, an explicit multi-root scope a handful; past this the port stops
// remembering and resolves each further root on every use, exactly as an unbound port does.
const OPERATION_ROOT_IDENTITIES_MAX = 16;

/**
 * One operation's port that admits each workspace root once: the first successful resolution of a
 * root's canonical identity holds for the rest of the operation, the same structural binding
 * discovery.ts and repoSearchEntries.ts give their walks. Without it every per-file read resolved
 * the root's realpath again (four times per file in a repository search; on Windows each native
 * realpath opens a handle), and a root repointed mid-operation was admitted afresh by whichever read
 * met it. A failed resolution is not remembered, so it fails again on the next use, as before.
 * Create one per operation, never per process: a later operation must admit the root on its own.
 */
export function workspaceFsWithOperationRootIdentity(fs: WorkspaceFs): WorkspaceFs {
  const admitted = new Map<string, string>();
  const bound = forwardWorkspaceFs(fs, (root): string => {
    const known = admitted.get(root);
    if (known !== undefined) return known;
    const canonical = fs.canonicalWorkspaceRoot?.(root) ?? fs.realPath(root);
    if (admitted.size < OPERATION_ROOT_IDENTITIES_MAX) admitted.set(root, canonical);
    return canonical;
  });
  return preserveOwnedRootAuthority(fs, bound);
}

export function assertCanonicalWorkspaceRootIdentity(fs: WorkspaceFs, canonicalRoot: string): void {
  if (!validAbsoluteRoot(canonicalRoot) || fs.realPath(canonicalRoot) !== canonicalRoot) {
    throwDeniedWorkspaceRoot();
  }
}

function assertAllowedResolvedWorkspaceRoot(realBase: string, lexicalRoot: string): string {
  if (
    deniedWorkspaceRootPath(lexicalRoot) ||
    deniedWorkspaceRootPath(realBase) ||
    realRootIsDeniedViaSymlink(realBase, lexicalRoot)
  ) {
    throwDeniedWorkspaceRoot();
  }
  return realBase;
}

function ownsExactWorkspaceRoot(fs: WorkspaceFs, lexicalRoot: string): boolean {
  const ownedRoot = ownedWorkspaceRootAuthority(fs);
  return ownedRoot !== undefined && validAbsoluteRoot(ownedRoot) && ownedRoot === lexicalRoot;
}

// Internal containment also protects Keiko-owned roots such as ~/.keiko/task-workspaces and the
// Git-history adapter's already-authorized metadata root. Those roots may intentionally live below
// an always-denied user-workspace segment, but must still have one stable canonical identity and
// must never relocate to a different denied locus.
function resolveContainedWorkspaceRealRoot(fs: WorkspaceFs, lexicalRoot: string): string {
  if (!validAbsoluteRoot(lexicalRoot)) throwDeniedWorkspaceRoot();
  const realBase = fs.canonicalWorkspaceRoot?.(lexicalRoot) ?? fs.realPath(lexicalRoot);
  if (realRootIsDeniedViaSymlink(realBase, lexicalRoot)) throwDeniedWorkspaceRoot();
  return realBase;
}

// Effectful consumers need one stable canonical identity. Resolve exactly once, then classify and
// return that same result so a mutable alias cannot present one target to policy and another to IO.
export function resolveExistingAllowedWorkspaceRealRoot(
  fs: WorkspaceFs,
  lexicalRoot: string,
): string {
  const ownedRoot = ownsExactWorkspaceRoot(fs, lexicalRoot);
  if (!validAbsoluteRoot(lexicalRoot) || (deniedWorkspaceRootPath(lexicalRoot) && !ownedRoot)) {
    throwDeniedWorkspaceRoot();
  }
  const realBase = resolveContainedWorkspaceRealRoot(fs, lexicalRoot);
  if (ownedRoot) {
    if (realBase !== lexicalRoot) throwDeniedWorkspaceRoot();
    return realBase;
  }
  return assertAllowedResolvedWorkspaceRoot(realBase, lexicalRoot);
}
export interface ContainedRealPathInfo {
  readonly path: string;
  readonly realRelative: string;
  // The strictly resolved workspace root. Exposed so the read path can deny a benign-named root
  // symlink that resolves into a protected location — a denied segment that lives in the realpath'd
  // ROOT is invisible to the root-relative deny checks.
  readonly realBase: string;
  // Set only when the path itself did not resolve and `realRelative` names its nearest existing
  // parent: the closed class of that failure. Walkers count a vanished or locked entry instead of
  // mistaking the parent fallback for a symbolic link, and fail closed on "unclassified" (#4434).
  readonly unresolved?: WorkspaceEntryAvailability | "unclassified";
}

function normalizeRelativePath(path: string): string {
  return process.platform === "win32" ? path.replaceAll("\\", "/") : path;
}

/**
 * One positive trust-boundary predicate for consumers that intend to access an existing path.
 * Containment alone is insufficient: a canonical target can still differ from the requested path,
 * resolve below a denied segment, or sit below a benign lexical root symlinked into protected state.
 */
export function isCanonicalAllowedContainedPath(
  info: ContainedRealPathInfo,
  lexicalRoot: string,
  requestedRelativePath: string,
): boolean {
  const requested = normalizeRelativePath(requestedRelativePath);
  const realRelative = normalizeRelativePath(info.realRelative);
  return (
    requested === realRelative &&
    !isDenied(requested) &&
    !isDenied(realRelative) &&
    !realRootIsDeniedViaSymlink(info.realBase, lexicalRoot)
  );
}

/**
 * Positive classification for a missing target whose nearest existing parent was contained.
 * This authorizes an existence probe only; callers must still require the exact predicate above
 * before enumerating or reading. Segment-aware prefix matching rejects in-workspace parent aliases.
 * Every info this module produces has passed containedRealPathInfoFromBase, which refuses a final
 * component the port reports as a symlink when the path itself does not resolve, so a target
 * classified here is a missing name rather than a link whose destination was never resolved.
 */
export function isAllowedContainedPathParent(
  info: ContainedRealPathInfo,
  lexicalRoot: string,
  requestedRelativePath: string,
): boolean {
  const requested = normalizeRelativePath(requestedRelativePath);
  const realRelative = normalizeRelativePath(info.realRelative);
  const parentMatches =
    realRelative.length === 0 ||
    requested === realRelative ||
    requested.startsWith(`${realRelative}/`);
  return (
    parentMatches &&
    !isDenied(requested) &&
    !isDenied(realRelative) &&
    !realRootIsDeniedViaSymlink(info.realBase, lexicalRoot)
  );
}

// `realPath` fails the same way for a genuinely missing leaf and for a leaf that exists as a symlink
// whose target does not resolve (a dangling link, or a link cycle). Only the first is a create
// target. The second names a link, so an effect caller that opens it for writing follows it to a
// location this containment never resolved and cannot classify — including one outside the root.
// `stat` is the port's no-follow metadata read (`nodeWorkspaceFs` backs it with `lstat`, and
// discovery already skips entries on its `isSymbolicLink`), so a link reported here is enough to
// refuse. A `stat` that fails leaves the missing-leaf classification below untouched.
function unresolvableSymbolicLinkLeaf(fs: WorkspaceFs, absolutePath: string): boolean {
  try {
    return fs.stat(absolutePath).isSymbolicLink;
  } catch (error) {
    if (error instanceof StructuralExecutionStoppedError || error instanceof PathDeniedError) {
      throw error;
    }
    return false;
  }
}

function containedRealPathInfoFromBase(
  fs: WorkspaceFs,
  realBase: string,
  absolutePath: string,
): ContainedRealPathInfo {
  try {
    const target = fs.realPath(absolutePath);
    if (!isWithinWorkspace(realBase, target)) {
      throw new PathEscapeError(
        `path escapes the workspace boundary via symlink: ${absolutePath}`,
        absolutePath,
      );
    }
    return { path: target, realRelative: toRelative(realBase, target), realBase };
  } catch (error) {
    if (error instanceof PathEscapeError || error instanceof StructuralExecutionStoppedError) {
      throw error;
    }
    if (unresolvableSymbolicLinkLeaf(fs, absolutePath)) {
      throw new PathEscapeError(
        `refusing an unresolvable symlink at the workspace boundary: ${absolutePath}`,
        absolutePath,
      );
    }
    const parentReal = realNearestExisting(fs, absolutePath);
    if (!isWithinWorkspace(realBase, parentReal)) {
      throw new PathEscapeError(
        `path escapes the workspace boundary via symlink: ${absolutePath}`,
        absolutePath,
      );
    }
    return {
      path: absolutePath,
      realRelative: toRelative(realBase, parentReal),
      realBase,
      unresolved: workspaceEntryAvailabilityFailure(error) ?? "unclassified",
    };
  }
}

export function containedRealPathInfo(
  fs: WorkspaceFs,
  root: string,
  absolutePath: string,
): ContainedRealPathInfo {
  return containedRealPathInfoFromBase(
    fs,
    resolveExistingAllowedWorkspaceRealRoot(fs, root),
    absolutePath,
  );
}

/**
 * Internal-root containment for a root whose owning layer has already proved its authority.
 * This is intentionally distinct from user-workspace admission: Keiko-managed state and the sole
 * Git metadata adapter may live below a globally denied segment, while relocation still fails.
 */
export function containedRealPathInfoWithinOwnedRoot(
  fs: WorkspaceFs,
  root: string,
  absolutePath: string,
): ContainedRealPathInfo {
  return containedRealPathInfoFromBase(
    fs,
    resolveContainedWorkspaceRealRoot(fs, root),
    absolutePath,
  );
}

// Asserts that `absolutePath` (already lexically contained) does not escape `root` via a symlink.
// For an existing target, the target's own realpath must stay within the real root. For a
// not-yet-existing target (create), the nearest existing ancestor's realpath must stay within it,
// which blocks `create through a symlinked directory` (the S-H1 .git/hooks escalation). A final
// component the port reports as a symlink when the path does not resolve is refused outright rather
// than treated as a create target: the write would follow that link off this proven ground.
// Returns the canonical real path to hand to IO (existing case) or the lexically-resolved path
// (pure-create case where the target itself has no realpath yet).
export function assertContainedRealPath(
  fs: WorkspaceFs,
  root: string,
  absolutePath: string,
  _label: string,
): string {
  const info = containedRealPathInfo(fs, root, absolutePath);
  return info.path;
}

/** Call only after the owning layer has proved authority over `root`. */
export function assertContainedRealPathWithinOwnedRoot(
  fs: WorkspaceFs,
  root: string,
  absolutePath: string,
  _label: string,
): string {
  return containedRealPathInfoWithinOwnedRoot(fs, root, absolutePath).path;
}
