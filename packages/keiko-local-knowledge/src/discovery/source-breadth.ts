// How broad a folder source is, decided once for every way a folder reaches a pod (the native
// dialog, the typed path, a rebind, the API). A wrong click in a macOS or Windows folder dialog
// returns the folder it shows, so "Open" with nothing selected can hand Keiko a person's whole
// Desktop. A broad folder is therefore added only after the person saw how many files it holds:
// it is the home folder, a folder directly inside it (Desktop, Documents, Downloads, …), a
// filesystem or volume root, or it holds more files than a pod usually needs.
//
// The count reuses the indexing walk (same filters, same containment) and stops one past the bound,
// so assessing a home folder reads only as far as it must.

import { dirname, parse, resolve } from "node:path";
import type { KnowledgeSourceScope } from "@oscharko-dev/keiko-contracts";
import type { WorkspaceFs } from "@oscharko-dev/keiko-workspace";
import { DEFAULT_DISCOVERY_OPTIONS } from "./types.js";
import { walkSource } from "./walk.js";

/** More files than this ask first, wherever the folder is. */
export const BROAD_SOURCE_FILE_COUNT = 500;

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
}

function sourceRoot(scope: KnowledgeSourceScope): string | undefined {
  if (scope.kind === "folder") return scope.rootPath;
  if (scope.kind === "repository") return scope.repositoryRoot;
  return undefined;
}

/** macOS and Windows file systems ignore case by default, so `~/desktop` is the Desktop. */
function pathKey(path: string, platform: NodeJS.Platform): string {
  const resolved = resolve(path);
  return platform === "darwin" || platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** The home folder, a folder directly inside it, or a filesystem or volume root. */
export function isBroadSourceLocation(
  rootPath: string,
  homeDir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const root = pathKey(rootPath, platform);
  const home = pathKey(homeDir, platform);
  if (root === pathKey(parse(resolve(rootPath)).root, platform)) return true;
  if (root === home || dirname(root) === home) return true;
  // macOS volumes and the folder that holds every home folder.
  return dirname(root) === pathKey("/Volumes", platform) || root === dirname(home);
}

function countFiles(fs: WorkspaceFs, scope: KnowledgeSourceScope, bound: number): number {
  let count = 0;
  for (const item of walkSource(fs, scope, DEFAULT_DISCOVERY_OPTIONS)) {
    if (item.kind === "file") count += 1;
    if (count > bound) break;
  }
  return count;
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
  const fileCount = countFiles(fs, scope, bound);
  const capped = fileCount > bound;
  if (isBroadSourceLocation(root, options.homeDir)) {
    return { broad: true, reason: "location", fileCount: Math.min(fileCount, bound), capped };
  }
  if (capped) return { broad: true, reason: "file-count", fileCount: bound, capped };
  return { broad: false, fileCount };
}
