// Shared realpath-containment helpers for the launcher. Extracted from `launcher.ts`
// so `launcher-state.ts` can apply the same boundary at state-file parse time without
// each call site repeating the check (defense-in-depth against state-file tampering;
// see ADR-0024 §9 / #125 security audit findings F1/F2).
//
// The helpers operate on textual paths AND the filesystem. They realpath the deepest
// existing ancestor of both the approved dir and the target, so:
//
//   - `/tmp/foo` ⇄ `/private/tmp/foo` (macOS symlink-redirected tmp) compare EQUAL;
//   - a symlink at the still-textual tail is NOT silently followed (we stop walking at
//     the first existing component and append the tail verbatim);
//   - the walk is bounded by 64 path components to guarantee termination.
//
// `assertRealpathContained` is the PRIMARY symlink defense; `assertApprovedDirNotSymlink`
// / `assertTargetNotSymlink` in `launcher.ts` are leaf-only defense-in-depth (see header
// comments there).

import { lstatSync, readlinkSync, realpathSync, type Stats } from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  parse,
  relative,
  resolve,
  sep,
  win32,
} from "node:path";
import { LauncherError } from "./launcher-platforms.js";
import { safeForTerminal } from "./terminal-text.js";

// Two leading separators spell a network share or a device. On Windows, any file-system call on such
// a path contacts its host with the signed-in user's credentials, so a path read from a state file,
// which can arrive with a cloned repository or an archive, is judged by spelling before anything
// touches it.
export function isNetworkPath(path: string): boolean {
  return /^[\\/]{2}/u.test(path);
}

export function linkedShortcutProjectError(): LauncherError {
  return new LauncherError(
    "SHORTCUT_FOLDER_LINKED",
    "keiko: the project folder uses a link. Open the real project folder and run the command again.",
  );
}

export function isNativePathWithin(base: string, dir: string): boolean {
  const tail = relative(base, dir);
  return tail !== ".." && !tail.startsWith(`..${sep}`) && !isAbsolute(tail);
}

export function assertShortcutDataContained(home: string, dir: string): void {
  if (!isAbsolute(dir) || isNetworkPath(dir) || dir.includes("\0")) throw dataFolderOutsideHome();
  const base = [home, resolveWithExistingAncestor(home)].find((path) =>
    isNativePathWithin(path, dir),
  );
  if (base === undefined || !linksStayWithin(base, dir)) throw dataFolderOutsideHome();
  try {
    assertRealpathContained(home, dir);
  } catch (error) {
    if (error instanceof LauncherError && error.code === "PATH_ESCAPE")
      throw dataFolderOutsideHome();
    throw error;
  }
}

function dataFolderOutsideHome(): LauncherError {
  return new LauncherError(
    "SHORTCUT_STATE_ESCAPE",
    "keiko launcher: a shortcut needs its data folders inside your home folder. Choose a data folder there and try again.",
  );
}

// True when `path` is absolute and spelled at or below `approvedDir`, compared with the Windows rules
// and without any file access. A path read from a state file is looked at only then: resolving any
// other one already touches it, and a link or share it names would be contacted. The folder can
// itself be on a share (a redirected home folder).
export function isSpelledWithin(approvedDir: string, path: string): boolean {
  if (!win32.isAbsolute(path)) return false;
  if (isNetworkPath(path) && !isNetworkPath(approvedDir)) return false;
  const spelled = (value: string): string => win32.resolve(value).toLowerCase();
  const target = spelled(path);
  const base = spelled(approvedDir);
  return target === base || target.startsWith(`${base}\\`);
}

const NOT_LOOKED_AT: ReadonlySet<string | undefined> = new Set([
  "ENOENT",
  "ENOTDIR",
  "EACCES",
  "EPERM",
]);

// The entry at `path` itself, never the target of a link. A missing entry and one the system does
// not let us look at both answer undefined: the upper folders of a home folder on a Windows share
// are often hidden from the user who owns the folder below them.
export function entryAt(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if (NOT_LOOKED_AT.has((error as NodeJS.ErrnoException).code)) return undefined;
    throw error;
  }
}

// The first link on the way to `path`, walked from the top, so that nothing beneath a link is ever
// looked at: its target can be a network share, and on Windows looking at it contacts that host.
export function firstLinkOn(
  path: string,
  look: (part: string) => Stats | undefined = entryAt,
): string | undefined {
  const full = resolve(path);
  let cursor = parse(full).root;
  for (const part of relative(cursor, full).split(sep)) {
    cursor = join(cursor, part);
    if (look(cursor)?.isSymbolicLink() === true) return cursor;
  }
  return undefined;
}

// A step up behind a name (`a/..`) and a path relative to a drive's current folder (`C:a`) lead
// somewhere that only following the link tells.
function isReadableLinkText(text: string): boolean {
  if (/^[A-Za-z]:(?![\\/])/u.test(text)) return false;
  const parts = text.split(/[\\/]/u).filter((part) => part !== "" && part !== ".");
  const firstName = parts.findIndex((part) => part !== "..");
  return firstName === -1 || !parts.includes("..", firstName);
}

const MAX_LINKS = 64;

// `path` with its first link replaced by what the link says; undefined when no link is left. Reads
// only the link's text and never its target. A text that cannot be judged answers "", which lies
// within no folder.
function withFirstLinkReplaced(path: string): string | undefined {
  const link = firstLinkOn(path);
  if (link === undefined) return undefined;
  const text = readlinkSync(link);
  if (!isReadableLinkText(text)) return "";
  const target = isNetworkPath(text) ? text : resolve(dirname(link), text);
  const rest = relative(link, resolve(path));
  return rest === "" ? target : `${target}${sep}${rest}`;
}

// `path`, as a link's text spells it, below the real folder of `base`; undefined when it leads
// elsewhere. A place outside can still be another spelling of the folder (macOS spells `/private/tmp`
// as `/tmp`), so the links above it are replaced by what they say. The place itself is never looked
// at, nor anything on a share or on a volume other than the folder's own.
function respelledWithin(base: string, realBase: string, path: string): string | undefined {
  const volumeOf = (place: string): string => parse(resolve(place)).root.toLowerCase();
  const volumes = new Set([volumeOf(base), volumeOf(realBase)]);
  let spelling = path;
  for (let hop = 0; hop < MAX_LINKS; hop += 1) {
    if (isSpelledWithin(realBase, spelling)) return spelling;
    if (isSpelledWithin(base, spelling)) return join(realBase, relative(resolve(base), spelling));
    if (spelling === "" || isNetworkPath(spelling)) return undefined;
    if (!volumes.has(volumeOf(spelling))) return undefined;
    const above = withFirstLinkReplaced(dirname(spelling));
    if (above === undefined || above === "") return undefined;
    spelling = `${above}${sep}${basename(spelling)}`;
  }
  return undefined;
}

// True when every link on the way from `base` to `path` stays within `base`, so that `path` can be
// resolved without reaching anything else. `base` is trusted and resolved itself.
export function linksStayWithin(base: string, path: string): boolean {
  const realBase = resolveWithExistingAncestor(base);
  let pending = join(realBase, relative(resolve(base), resolve(path)));
  for (let hop = 0; hop < MAX_LINKS; hop += 1) {
    const next = withFirstLinkReplaced(pending);
    if (next === undefined) return true;
    const inside = respelledWithin(base, realBase, next);
    if (inside === undefined) return false;
    pending = inside;
  }
  return false;
}

// True when `path` is another spelling of `folder` through links, judged by the links' texts alone:
// a link that names a share is never looked through.
export function isSpellingOf(folder: string, path: string): boolean {
  const names = [folder, resolveWithExistingAncestor(folder)];
  let pending: string | undefined = path;
  for (let hop = 0; hop < MAX_LINKS && pending !== undefined; hop += 1) {
    const spelling = pending;
    if (names.some((name) => isSpelledWithin(name, spelling) && isSpelledWithin(spelling, name))) {
      return true;
    }
    if (isNetworkPath(spelling) || !win32.isAbsolute(spelling)) return false;
    pending = withFirstLinkReplaced(spelling);
  }
  return false;
}

function realpathOrResolve(p: string): string {
  // PR-review follow-up (Codex thread 3771387240 + 3771468992): every errno from realpath
  // propagates. The caller only calls realpathOrResolve on an ALREADY-EXISTING segment
  // (segmentExists ran first in resolveWithExistingAncestor), so ENOENT here means
  // realpathSync could not resolve the path — the segment exists (per lstat) but its
  // symlink target is missing. That is a dangling symlink pointing outside the validated
  // boundary; approving the unresolved textual path would let a later mkdir-then-open
  // follow the symlink outside home. Fail loud instead.
  return realpathSync(p);
}

// Walks up `p`'s ancestry until it finds an existing one; returns the realpath of that
// existing ancestor concatenated with the not-yet-existing tail. This lets us compare
// paths consistently even when leaves don't exist (mkdir not yet called), without
// silently following a symlinked ancestor: the realpath is taken of the FIRST existing
// segment in the chain, so symlinks along the still-textual tail are not resolved.
export function resolveWithExistingAncestor(p: string): string {
  const absolute = resolve(p);
  const tail: string[] = [];
  let current = absolute;
  for (let i = 0; i < 64; i += 1) {
    // PR-review follow-up (Codex thread 3771128753): use lstatSync directly so an
    // EACCES/EIO on the current segment propagates instead of being collapsed to
    // "absent" by existsSync — the latter would treat an inaccessible symlinked
    // ancestor as a still-textual tail and reconstruct the path without resolving
    // through the symlink, defeating the containment check.
    const existsHere = segmentExists(current);
    if (existsHere) {
      if (tail.length === 0) return realpathOrResolve(current);
      tail.reverse();
      return join(realpathOrResolve(current), ...tail);
    }
    tail.push(current.split(sep).pop() ?? "");
    const parent = dirname(current);
    if (parent === current) return absolute;
    current = parent;
  }
  // PR-review follow-up (Codex thread 3771684329): fail closed when we exhaust the 64-hop
  // bound without finding an existing ancestor. Returning the unresolved textual path let
  // a deep chain of non-existent segments below a symlinked ancestor pass containment,
  // and lifecycle's later mkdir/open would then follow the symlink outside home.
  throw new LauncherError(
    "PATH_ESCAPE",
    "keiko launcher: refusing to resolve a path deeper than 64 uncreated components; " +
      "no ancestor resolved within the bound.",
  );
}

function segmentExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

// Asserts that `target` is contained within `approvedDir` AFTER both have been resolved
// against the real filesystem. We realpath the deepest-existing ancestor of BOTH sides
// so `/tmp` ⇄ `/private/tmp` (macOS) and other symlinked-ancestor cases compare equal,
// while symlinks at the still-textual tail are NOT silently followed.
export function assertRealpathContained(approvedDir: string, target: string): void {
  if (!isRealpathContained(approvedDir, target)) {
    throw new LauncherError(
      "PATH_ESCAPE",
      `keiko launcher: refusing to write outside the approved directory.\n  approved: ${resolveWithExistingAncestor(approvedDir)}\n  target:   ${safeForTerminal(resolveWithExistingAncestor(target))}`,
    );
  }
}

// Predicate form of `assertRealpathContained` — does not throw. Used by parse-time
// filtering where we want to silently drop tampered entries (and emit a stderr warning)
// rather than abort the entire `loadState` call.
export function isRealpathContained(approvedDir: string, target: string): boolean {
  // A judgement of the text collapses `..`; the file system first follows the link in front of
  // it. Only a path that reads the same both ways can be judged, and Keiko records no other.
  if (normalize(target) !== target) return false;
  const realApproved = resolveWithExistingAncestor(approvedDir);
  const realTarget = resolveWithExistingAncestor(target);
  return realTarget === realApproved || realTarget.startsWith(realApproved + sep);
}
