// The PATH producer of the install inventory (#3618).
//
// PATH is read as the shell reads it, without searching anything else: each listed folder is
// checked for the few names a Keiko shim can have (regular files only), and the install behind a
// shim is looked for only where npm puts the package or, for a portable root on PATH, in that root.
// Windows needs care: `keiko`, `keiko.cmd` and `keiko.ps1` in one folder are one install, folders
// differ only in case or a trailing separator, entries can be quoted, missing, relative or carry an
// unexpanded `%VAR%`. The first folder with a hit wins; every later one is reported as shadowed.
// Shim contents are never read.

import { existsSync, lstatSync, readlinkSync, statSync } from "node:fs";
import { environmentVariableValue } from "@oscharko-dev/keiko-contracts/runtime/process-environment";
import type {
  InstallCandidate,
  InstallInventoryScope,
  InstallInventorySkip,
  InstallSourceResult,
  InstalledAs,
  PathRole,
} from "./install-inventory.js";
import type { InstallReadFailureLog } from "./install-inventory-failures.js";
import {
  canonicalIdentity,
  foldsCase,
  isExistingDirectory,
  packageCandidate,
  packageRootOfCliEntry,
  pathApiFor,
  realPathOrSelf,
} from "./install-inventory-package.js";
import { portableRootCandidate } from "./install-inventory-portable.js";

// Far above any real PATH; a longer one is reported as truncated rather than read in full.
export const MAX_PATH_ENTRIES = 256;

// On Windows cmd.exe and PowerShell start only names with an executable extension, so these decide
// whether a folder holds a Keiko; the extensionless `keiko` npm writes beside them (for Git Bash)
// belongs to the same install and never makes a folder the winner on its own.
const WINDOWS_SHIM_NAMES = ["keiko.cmd", "keiko.ps1", "keiko.exe", "keiko.bat"] as const;
const POSIX_SHIM_NAMES = ["keiko"] as const;
const UNEXPANDED_WINDOWS_VARIABLE = /%[^%\\/]+%/u;

export interface PathFolder {
  readonly folder: string;
  // The comparison key: case-folded where the file system folds case.
  readonly key: string;
}

export interface ParsedPathValue {
  readonly folders: readonly PathFolder[];
  readonly skipped: readonly InstallInventorySkip[];
}

export function shimNamesFor(platform: NodeJS.Platform): readonly string[] {
  return platform === "win32" ? WINDOWS_SHIM_NAMES : POSIX_SHIM_NAMES;
}

function pathSkip(
  reason: InstallInventorySkip["reason"],
  location: string | undefined,
): InstallInventorySkip {
  return { source: "path", reason, location };
}

function withoutTrailingSeparator(folder: string, platform: NodeJS.Platform): string {
  const api = pathApiFor(platform);
  const rootLength = api.parse(folder).root.length;
  let end = folder.length;
  while (end > rootLength && (folder[end - 1] === api.sep || folder[end - 1] === "/")) end -= 1;
  return folder.slice(0, end);
}

// cmd.exe removes every double quote from a PATH entry; a POSIX shell keeps them as characters.
function unquoted(entry: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? entry.replaceAll('"', "") : entry;
}

type EntryVerdict = PathFolder | InstallInventorySkip | undefined;

// cmd.exe splits PATH on `;` outside double quotes only, so `"C:\a;b"` stays one folder.
export function splitWindowsPath(value: string): string[] {
  const entries: string[] = [];
  let current = "";
  let quoted = false;
  for (const character of value) {
    if (character === '"') quoted = !quoted;
    if (character === ";" && !quoted) {
      entries.push(current);
      current = "";
    } else {
      current += character;
    }
  }
  entries.push(current);
  return entries;
}

function classifyEntry(raw: string, platform: NodeJS.Platform): EntryVerdict {
  const entry = unquoted(raw, platform).trim();
  // cmd.exe ignores an empty entry; a POSIX shell searches the current folder for it.
  if (entry.length === 0)
    return platform === "win32" ? undefined : pathSkip("path-entry-relative", ".");
  if (platform === "win32" && UNEXPANDED_WINDOWS_VARIABLE.test(entry)) {
    return pathSkip("path-entry-unexpanded", entry);
  }
  const api = pathApiFor(platform);
  if (!api.isAbsolute(entry)) return pathSkip("path-entry-relative", entry);
  const folder = withoutTrailingSeparator(api.normalize(entry), platform);
  return { folder, key: foldsCase(platform) ? folder.toLowerCase() : folder };
}

function isSkip(verdict: PathFolder | InstallInventorySkip): verdict is InstallInventorySkip {
  return "reason" in verdict;
}

// Pure: the folders PATH lists, in order and without duplicates, plus what was not usable.
export function parsePathValue(
  value: string | undefined,
  platform: NodeJS.Platform,
): ParsedPathValue {
  if (value === undefined || value.trim().length === 0) {
    return { folders: [], skipped: [pathSkip("path-unset", undefined)] };
  }
  const entries = platform === "win32" ? splitWindowsPath(value) : value.split(":");
  const folders: PathFolder[] = [];
  const skipped: InstallInventorySkip[] = [];
  const seen = new Set<string>();
  for (const raw of entries.slice(0, MAX_PATH_ENTRIES)) {
    const verdict = classifyEntry(raw, platform);
    if (verdict === undefined) continue;
    if (isSkip(verdict)) {
      skipped.push(verdict);
    } else if (!seen.has(verdict.key)) {
      seen.add(verdict.key);
      folders.push(verdict);
    }
  }
  if (entries.length > MAX_PATH_ENTRIES)
    skipped.push(pathSkip("path-entries-truncated", undefined));
  return { folders, skipped };
}

export function isNodeModulesBin(folder: string, platform: NodeJS.Platform): boolean {
  const api = pathApiFor(platform);
  const name = (path: string): string =>
    foldsCase(platform) ? api.basename(path).toLowerCase() : api.basename(path);
  return name(folder) === ".bin" && name(api.dirname(folder)) === "node_modules";
}

/** The npm package a shim folder starts, and how it was installed when not globally. */
export interface ShimPackage {
  readonly root: string;
  readonly installedAs?: InstalledAs;
}

/**
 * Where npm put the package a shim in `folder` starts, or `undefined` when Keiko cannot tell how the
 * POSIX `keiko` in it was installed. Only these fixed places are looked at.
 */
export function packageForShimFolder(
  folder: string,
  platform: NodeJS.Platform,
  readFailureLog: InstallReadFailureLog,
): ShimPackage | undefined {
  const api = pathApiFor(platform);
  if (isNodeModulesBin(folder, platform)) {
    return {
      root: api.join(api.dirname(folder), "@oscharko-dev", "keiko"),
      installedAs: "project-bin",
    };
  }
  if (platform === "win32")
    return { root: api.join(folder, "node_modules", "@oscharko-dev", "keiko") };
  // npm's own command link, also one a half-installed package left dangling, names its prefix.
  const prefix = api.dirname(folder);
  if (api.basename(folder) === "bin" && isNpmCommandLink(prefix, platform, readFailureLog)) {
    return { root: api.join(prefix, "lib", "node_modules", "@oscharko-dev", "keiko") };
  }
  // Any other link counts only when it leads into a package whose install Keiko recognizes.
  const linked = packageRootOfCliEntry(
    realPathOrSelf(api.join(folder, "keiko"), readFailureLog),
    platform,
  );
  return linked === undefined ? undefined : recognizedPackage(linked, platform, readFailureLog);
}

/** A package in a project's `node_modules` (beside its package.json) or in a POSIX npm prefix. */
export function recognizedPackage(
  root: string,
  platform: NodeJS.Platform,
  readFailureLog: InstallReadFailureLog,
): ShimPackage | undefined {
  const api = pathApiFor(platform);
  const scope = api.dirname(root);
  const modules = api.dirname(scope);
  if (api.basename(scope) !== "@oscharko-dev" || api.basename(modules) !== "node_modules") {
    return undefined;
  }
  const owner = api.dirname(modules);
  if (hasProjectManifest(owner, platform, readFailureLog))
    return { root, installedAs: "project-bin" };
  const globalPrefix =
    api.basename(owner) === "lib" && isNpmCommandLink(api.dirname(owner), platform, readFailureLog);
  return globalPrefix ? { root } : undefined;
}

function shimCandidate(
  folder: string,
  context: InstallInventoryScope,
  pathRole: PathRole,
): InstallCandidate {
  const found = packageForShimFolder(folder, context.platform, context.readFailureLog);
  if (found === undefined || !existsSync(found.root)) {
    // A portable root on PATH starts its own launcher, `Keiko.exe` on Windows.
    const portable = portableRootCandidate(folder, context, { kind: "path-shim", pathRole });
    if (portable !== undefined) return portable;
    return {
      kind: "path-shim",
      version: undefined,
      location: folder,
      identity: canonicalIdentity(folder, context),
      finding: "layout-unrecognized",
      pathRole,
    };
  }
  const candidate = packageCandidate({ kind: "path-shim", root: found.root, context, pathRole });
  return found.installedAs === undefined
    ? candidate
    : { ...candidate, installedAs: found.installedAs };
}

/**
 * Whether a path names a regular file (links followed). A folder called `keiko` is no command the
 * shell starts. A path that cannot be checked is recorded as a `folder-stat` read failure.
 */
export function regularFileProbe(readFailureLog: InstallReadFailureLog): (path: string) => boolean {
  return recordingProbe(
    readFailureLog,
    (path) => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false,
  );
}

/**
 * A probe for a file or a link, also a link whose target is gone: npm's POSIX command is a link
 * into the package, and a half-installed package leaves it dangling while it still shows where npm
 * put Keiko.
 */
export function fileOrLinkProbe(readFailureLog: InstallReadFailureLog): (path: string) => boolean {
  return recordingProbe(readFailureLog, (path) => {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    return entry !== undefined && (entry.isFile() || entry.isSymbolicLink());
  });
}

/**
 * Whether `<prefix>/bin/keiko` is npm's command link into `<prefix>/lib/node_modules/@oscharko-dev/keiko`,
 * the POSIX global prefix layout. The link's own text is read, so a link that a half-installed package
 * left dangling still counts; a regular file or a link elsewhere is some other `keiko`.
 */
export function isNpmCommandLink(
  prefix: string,
  platform: NodeJS.Platform,
  readFailureLog: InstallReadFailureLog,
): boolean {
  const api = pathApiFor(platform);
  const packageRoot = api.join(prefix, "lib", "node_modules", "@oscharko-dev", "keiko");
  return recordingProbe(readFailureLog, (command) => {
    if (lstatSync(command, { throwIfNoEntry: false })?.isSymbolicLink() !== true) return false;
    const target = api.relative(
      packageRoot,
      api.resolve(api.dirname(command), readlinkSync(command)),
    );
    return target !== "" && !target.startsWith("..") && !api.isAbsolute(target);
  })(api.join(prefix, "bin", "keiko"));
}

function recordingProbe(
  readFailureLog: InstallReadFailureLog,
  check: (path: string) => boolean,
): (path: string) => boolean {
  return (path) => {
    try {
      return check(path);
    } catch (error) {
      readFailureLog.record("folder-stat", error, path);
      return false;
    }
  };
}

/**
 * Whether `folder` is a project: a project install writes its `package.json` beside `node_modules`, a
 * global npm folder has none. Without it, a project's next step would install into that folder.
 */
export function hasProjectManifest(
  folder: string,
  platform: NodeJS.Platform,
  readFailureLog: InstallReadFailureLog,
): boolean {
  return regularFileProbe(readFailureLog)(pathApiFor(platform).join(folder, "package.json"));
}

/** Whether `folder` holds a `keiko` the shell would start; all its shims together are one install. */
export function hasShim(
  folder: string,
  platform: NodeJS.Platform,
  isFile: (path: string) => boolean,
): boolean {
  const api = pathApiFor(platform);
  return shimNamesFor(platform).some((name) => isFile(api.join(folder, name)));
}

export function collectPathCandidates(context: InstallInventoryScope): InstallSourceResult {
  const parsed = parsePathValue(
    environmentVariableValue(context.env, "PATH", context.platform),
    context.platform,
  );
  const candidates: InstallCandidate[] = [];
  const skipped: InstallInventorySkip[] = [...parsed.skipped];
  const isFile = regularFileProbe(context.readFailureLog);
  for (const { folder } of parsed.folders) {
    if (!isExistingDirectory(folder, context.readFailureLog)) {
      skipped.push(pathSkip("path-entry-missing", folder));
      continue;
    }
    if (!hasShim(folder, context.platform, isFile)) continue;
    const pathRole: PathRole = candidates.length === 0 ? "winner" : "shadowed";
    candidates.push(shimCandidate(folder, context, pathRole));
  }
  return { candidates, skipped };
}
