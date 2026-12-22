// How broad a folder source is, decided once for every way a folder reaches a pod (the native
// dialog, the typed path, a rebind, the API). A wrong click in a macOS or Windows folder dialog
// returns the folder it shows, so "Open" with nothing selected can hand Keiko a person's whole
// Desktop. A broad folder is therefore added only after the person saw how many files it holds:
// it is a home folder or one of its top-level folders (including cloud redirects), a filesystem
// or volume root, or it holds more files than a pod usually needs.
//
// The count reuses the indexing walk (same filters, same containment) and stops one past the bound,
// so assessing a home folder reads only as far as it must. Directories cost work too, even empty
// ones, so the walk also stops after a fixed number of directory reads. A walk that stopped early
// (that budget, a directory with too many entries, the depth limit) never counts as complete: the
// folder then asks first, with "more than" the files seen so far.

import { posix, win32 } from "node:path";
import type { KnowledgeSourceScope } from "@oscharko-dev/keiko-contracts";
import type { WorkspaceFs } from "@oscharko-dev/keiko-workspace";
import { DEFAULT_DISCOVERY_OPTIONS } from "./types.js";
import { walkSource } from "./walk.js";

/** More files than this ask first, wherever the folder is. */
export const BROAD_SOURCE_FILE_COUNT = 500;

/** Directory reads one assessment may spend before it stops and asks first. */
export const BROAD_SOURCE_DIRECTORY_BUDGET = 2_000;

export type SourceBreadthReason = "location" | "file-count";

export type SourceBreadth =
  | { readonly broad: false; readonly fileCount: number }
  | {
      readonly broad: true;
      readonly reason: SourceBreadthReason;
      /** Files the walk found, at most one past the bound. */
      readonly fileCount: number;
      /** True when the walk stopped at the bound: there are more files than `fileCount`. */
      readonly capped: boolean;
    };

export interface SourceBreadthOptions {
  /** The person's home folder (`os.homedir()`). */
  readonly homeDir: string;
  readonly maxQuietFiles?: number;
  readonly maxDirectoryReads?: number;
}

function sourceRoot(scope: KnowledgeSourceScope): string | undefined {
  if (scope.kind === "folder") return scope.rootPath;
  if (scope.kind === "repository") return scope.repositoryRoot;
  return undefined;
}

/** macOS and Windows file systems ignore case by default, so `~/desktop` is the Desktop. */
function pathKey(path: string, platform: NodeJS.Platform): string {
  const resolved = (platform === "win32" ? win32 : posix).resolve(path);
  return platform === "darwin" || platform === "win32" ? resolved.toLowerCase() : resolved;
}

function macCloudLocation(parts: readonly string[]): boolean {
  const [first, second, third] = parts;
  if (first === "icloud drive") return parts.length <= 2;
  if (first !== "library" || parts.length > 4) return false;
  if (second === "cloudstorage") return true;
  return second === "mobile documents" && (third === undefined || third === "com~apple~clouddocs");
}

// A redirected Desktop or Documents can have a localised name, so apply the home rule to
// the sync root and its immediate children only.
function cloudLocation(parts: readonly string[], platform: NodeJS.Platform): boolean {
  const [first] = parts;
  const drive = platform === "darwin" || platform === "win32" ? "onedrive" : "OneDrive";
  if (first === drive || first?.startsWith(`${drive} - `)) return parts.length <= 2;
  return platform === "darwin" && macCloudLocation(parts);
}

function homeLocation(root: string, home: string, platform: NodeJS.Platform): boolean {
  const path = platform === "win32" ? win32 : posix;
  const parent = path.dirname(root);
  if (root === home || parent === home) return true;
  // The account may have a custom home or run from /root. Include the usual profile
  // directory too, but never treat every child of a drive root as a sibling home.
  const profiles = platform === "linux" ? "home" : "Users";
  const standard = pathKey(path.join(path.parse(root).root, profiles), platform);
  const homes = path.dirname(home);
  return (
    root === standard ||
    parent === standard ||
    root === homes ||
    (homes !== path.dirname(homes) && parent === homes)
  );
}

function mountLocation(root: string, home: string, platform: NodeJS.Platform): boolean {
  const path = platform === "win32" ? win32 : posix;
  const containers = ["/Volumes"];
  if (platform !== "win32") {
    const user = path.basename(home);
    containers.push("/mnt", "/media", "/run/media", `/media/${user}`, `/run/media/${user}`);
  }
  return containers.some((base) => {
    const mount = pathKey(base, platform);
    return root === mount || path.dirname(root) === mount;
  });
}

/** User profiles, personal and cloud folders, filesystem roots and mount points. */
export function isBroadSourceLocation(
  rootPath: string,
  homeDir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const path = platform === "win32" ? win32 : posix;
  const root = pathKey(rootPath, platform);
  const home = pathKey(homeDir, platform);
  return (
    root === path.dirname(root) ||
    homeLocation(root, home, platform) ||
    mountLocation(root, home, platform) ||
    cloudLocation(path.relative(home, root).split(path.sep), platform)
  );
}

interface FileCount {
  readonly count: number;
  /** False when the walk stopped before it saw every file. */
  readonly complete: boolean;
}

/** The same file system, whose directory reads end the walk once the budget is spent. */
function budgetedFs(fs: WorkspaceFs, budget: number, stop: AbortController): WorkspaceFs {
  let reads = 0;
  return {
    ...fs,
    readDir: (path, maxEntries): ReturnType<WorkspaceFs["readDir"]> => {
      reads += 1;
      if (reads > budget) stop.abort();
      return fs.readDir(path, maxEntries);
    },
  };
}

function countFiles(
  fs: WorkspaceFs,
  scope: KnowledgeSourceScope,
  bound: number,
  directoryBudget: number,
): FileCount {
  const stop = new AbortController();
  const options = { ...DEFAULT_DISCOVERY_OPTIONS, signal: stop.signal };
  let count = 0;
  for (const item of walkSource(budgetedFs(fs, directoryBudget, stop), scope, options)) {
    if (item.kind === "file") count += 1;
    if (count > bound) return { count, complete: true };
    if (item.kind === "error" && isWalkStop(item.error.code)) return { count, complete: false };
  }
  return { count, complete: !stop.signal.aborted };
}

// A limit or an abort means files went unseen; a single unreadable file or folder does not.
function isWalkStop(code: string): boolean {
  return code === "LIMIT_REACHED" || code === "CANCELLED";
}

/**
 * Whether a folder source needs the person's go-ahead before it is added. A file list is never
 * broad: the person picked each file.
 */
export function assessSourceBreadth(
  fs: WorkspaceFs,
  scope: KnowledgeSourceScope,
  options: SourceBreadthOptions,
): SourceBreadth {
  const root = sourceRoot(scope);
  if (root === undefined)
    return { broad: false, fileCount: scope.kind === "files" ? scope.files.length : 0 };
  const bound = options.maxQuietFiles ?? BROAD_SOURCE_FILE_COUNT;
  const counted = countFiles(
    fs,
    scope,
    bound,
    options.maxDirectoryReads ?? BROAD_SOURCE_DIRECTORY_BUDGET,
  );
  const fileCount = Math.min(counted.count, bound);
  const capped = counted.count > bound || !counted.complete;
  if (isBroadSourceLocation(root, options.homeDir)) {
    return { broad: true, reason: "location", fileCount, capped };
  }
  if (capped) return { broad: true, reason: "file-count", fileCount, capped };
  return { broad: false, fileCount };
}
