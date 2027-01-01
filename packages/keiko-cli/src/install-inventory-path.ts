// The PATH producer of the install inventory (#3618).
//
// PATH is read as the shell reads it, without searching anything else: each listed folder is
// checked for the few names a Keiko shim can have (regular files only), and the install behind a
// shim is looked for only where npm puts the package or, for a portable root on PATH, in that root.
// Windows needs care: `keiko`, `keiko.cmd` and `keiko.ps1` in one folder are one install, folders
// differ only in case or a trailing separator, entries can be quoted, missing, relative or carry an
// unexpanded `%VAR%`. The first folder with a hit wins; every later one is reported as shadowed.
// Shim contents are never read.

import { accessSync, constants, lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { environmentVariableValue } from "@oscharko-dev/keiko-contracts/runtime/process-environment";
import type {
  InstallCandidate,
  InstallInventoryScope,
  InstallInventorySkip,
  InstallSourceResult,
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
  probeInventoryPath,
  realPathOrSelf,
} from "./install-inventory-package.js";
import { portableRootCandidate } from "./install-inventory-portable.js";

// Far above any real PATH; a longer one is reported as truncated rather than read in full.
export const MAX_PATH_ENTRIES = 256;

// On Windows cmd.exe and PowerShell start only names with an executable extension, so these decide
// whether a folder holds a Keiko; the extensionless `keiko` npm writes beside them (for Git Bash)
// belongs to the same install and never makes a folder the winner on its own.
const WINDOWS_SHIM_NAMES = ["keiko.cmd", "keiko.ps1", "keiko.exe", "keiko.bat"] as const;
const WINDOWS_NPM_SHIM_NAMES = ["keiko.cmd", "keiko.ps1"] as const;
const POSIX_SHIM_NAMES = ["keiko"] as const;
const UNEXPANDED_WINDOWS_VARIABLE = /%[^%\\/]+%/u;

export interface PathFolder {
  readonly folder: string;
  // The comparison key: case-folded where the file system folds case.
  readonly key: string;
  readonly precededBySkip?: true;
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

function isUnexpandedVariable(
  entry: string,
  platform: NodeJS.Platform,
  directoryExists?: (folder: string) => boolean,
): boolean {
  // Percent pairs can also be literal. Never expand them or probe a relative path.
  return (
    platform === "win32" &&
    UNEXPANDED_WINDOWS_VARIABLE.test(entry) &&
    !(pathApiFor(platform).isAbsolute(entry) && directoryExists?.(entry))
  );
}

function classifyEntry(
  raw: string,
  platform: NodeJS.Platform,
  directoryExists?: (folder: string) => boolean,
): EntryVerdict {
  const entry = platform === "win32" ? unquoted(raw, platform).trim() : raw;
  // cmd.exe ignores an empty entry; a POSIX shell searches the current folder for it.
  if (entry.length === 0)
    return platform === "win32" ? undefined : pathSkip("path-entry-relative", ".");
  const api = pathApiFor(platform);
  if (isUnexpandedVariable(entry, platform, directoryExists)) {
    return pathSkip("path-entry-unexpanded", entry);
  }
  if (!api.isAbsolute(entry)) return pathSkip("path-entry-relative", entry);
  // Only the filesystem can resolve `..` following a symbolic link on POSIX.
  const spelling =
    platform !== "win32" && entry.split("/").includes("..") ? entry : api.normalize(entry);
  const folder = withoutTrailingSeparator(spelling, platform);
  return { folder, key: foldsCase(platform) ? folder.toLowerCase() : folder };
}

function isSkip(verdict: PathFolder | InstallInventorySkip): verdict is InstallInventorySkip {
  return "reason" in verdict;
}

// The folders PATH lists, in order and without duplicates, plus what was not usable.
export function parsePathValue(
  value: string | undefined,
  platform: NodeJS.Platform,
  directoryExists?: (folder: string) => boolean,
): ParsedPathValue {
  if (value === undefined || value.trim().length === 0) {
    return { folders: [], skipped: [pathSkip("path-unset", undefined)] };
  }
  const entries = platform === "win32" ? splitWindowsPath(value) : value.split(":");
  const folders: PathFolder[] = [];
  const skipped = new Map<string, InstallInventorySkip>();
  const seen = new Set<string>();
  for (const raw of entries.slice(0, MAX_PATH_ENTRIES)) {
    const verdict = classifyEntry(raw, platform, directoryExists);
    if (verdict === undefined) continue;
    if (isSkip(verdict)) {
      skipped.set(JSON.stringify([verdict.reason, verdict.location]), verdict);
    } else if (!seen.has(verdict.key)) {
      seen.add(verdict.key);
      folders.push(skipped.size === 0 ? verdict : { ...verdict, precededBySkip: true });
    }
  }
  if (
    entries.slice(MAX_PATH_ENTRIES).some((entry) => classifyEntry(entry, platform) !== undefined)
  ) {
    skipped.set("path-entries-truncated", pathSkip("path-entries-truncated", undefined));
  }
  return { folders, skipped: [...skipped.values()] };
}

function folderName(path: string, platform: NodeJS.Platform): string {
  const name = pathApiFor(platform).basename(path);
  return foldsCase(platform) ? name.toLowerCase() : name;
}

export function isNodeModulesBin(folder: string, platform: NodeJS.Platform): boolean {
  const api = pathApiFor(platform);
  return (
    folderName(folder, platform) === ".bin" &&
    folderName(api.dirname(folder), platform) === "node_modules"
  );
}

/** How npm installed Keiko's package: globally, into a project, or Keiko cannot tell. */
export type PackageInstallType = "global" | "project" | "unknown";

/** The npm package a shim folder starts, and how it was installed. */
export interface ShimPackage {
  readonly root: string;
  readonly installType: PackageInstallType;
}

type ShimResolution = ShimPackage | "foreign-link" | undefined;

function hasWindowsNpmShim(folder: string, readFailureLog: InstallReadFailureLog): boolean {
  const api = pathApiFor("win32");
  const isFile = regularFileProbe(readFailureLog);
  return WINDOWS_NPM_SHIM_NAMES.some((name) => isFile(api.join(folder, name)));
}

/**
 * How npm installed the package at `root`, `<owner>/node_modules/@oscharko-dev/keiko`. npm's own
 * sign of a global install wins: the shims beside `node_modules` on Windows, and on POSIX its command
 * link from `<prefix>/bin` into `<prefix>/lib/node_modules`. Next comes the project's package.json
 * beside `node_modules`. A folder named `lib` or a `node_modules` alone is no sign.
 */
export function packageInstallType(
  root: string,
  platform: NodeJS.Platform,
  readFailureLog: InstallReadFailureLog,
): PackageInstallType {
  const api = pathApiFor(platform);
  const owner = api.dirname(api.dirname(api.dirname(root)));
  const globalPrefix =
    platform === "win32"
      ? hasWindowsNpmShim(owner, readFailureLog)
      : folderName(owner, platform) === "lib" &&
        isNpmCommandLink(api.dirname(owner), platform, readFailureLog);
  if (globalPrefix) return "global";
  return hasProjectManifest(owner, platform, readFailureLog) ? "project" : "unknown";
}

/**
 * The npm package the shim starts, if known. A project link to a different program rules out both
 * the project's package and the portable fallback. Only these fixed places are looked at.
 */
export function packageForShimFolder(
  folder: string,
  platform: NodeJS.Platform,
  readFailureLog: InstallReadFailureLog,
): ShimResolution {
  const api = pathApiFor(platform);
  try {
    // npm's relative command link is interpreted inside the real directory. Ordinary paths
    // keep their spelling, including aliases in ancestor folders such as macOS /var.
    if (platform !== "win32" && lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink()) {
      folder = realpathSync.native(folder);
    }
  } catch (error) {
    readFailureLog.record("real-path", error, folder);
    return undefined;
  }
  if (platform === "win32") return windowsShimPackage(folder, readFailureLog);
  if (isNodeModulesBin(folder, platform))
    return projectShimPackage(folder, platform, readFailureLog);
  // npm's own command link, also one a half-installed package left dangling, names its prefix.
  const prefix = api.dirname(folder);
  if (
    folderName(folder, platform) === "bin" &&
    isNpmCommandLink(prefix, platform, readFailureLog)
  ) {
    const root = api.join(prefix, "lib", "node_modules", "@oscharko-dev", "keiko");
    return { root, installType: "global" };
  }
  // Any other link counts only when it leads into an npm package, installed however npm did it.
  const command = api.join(folder, "keiko");
  const linked = packageRootOfCliEntry(realPathOrSelf(command, readFailureLog), platform);
  return linked === undefined ? undefined : npmPackage(linked, platform, readFailureLog);
}

function windowsShimPackage(
  folder: string,
  readFailureLog: InstallReadFailureLog,
): ShimPackage | undefined {
  const api = pathApiFor("win32");
  // An executable without npm's command shims is not evidence that the adjacent package runs.
  if (
    regularFileProbe(readFailureLog)(api.join(folder, "keiko.exe")) &&
    !hasWindowsNpmShim(folder, readFailureLog)
  ) {
    return undefined;
  }
  const modules = isNodeModulesBin(folder, "win32")
    ? api.dirname(folder)
    : api.join(folder, "node_modules");
  const root = api.join(modules, "@oscharko-dev", "keiko");
  return { root, installType: packageInstallType(root, "win32", readFailureLog) };
}

/** The package behind a POSIX project's `node_modules/.bin`. */
function projectShimPackage(
  folder: string,
  platform: NodeJS.Platform,
  readFailureLog: InstallReadFailureLog,
): ShimResolution {
  const api = pathApiFor(platform);
  const root = api.join(api.dirname(folder), "@oscharko-dev", "keiko");
  const commandRoot = projectCommandRoot(folder, root, platform, readFailureLog);
  if (commandRoot === undefined) return "foreign-link";
  if (commandRoot !== root)
    return npmPackage(commandRoot, platform, readFailureLog) ?? "foreign-link";
  return { root, installType: packageInstallType(root, platform, readFailureLog) };
}

/** A regular shim uses the project package. A POSIX link names the command the shell starts. */
function projectCommandRoot(
  folder: string,
  projectRoot: string,
  platform: NodeJS.Platform,
  readFailureLog: InstallReadFailureLog,
): string | undefined {
  const api = pathApiFor(platform);
  const command = api.join(folder, "keiko");
  let realCommand: string;
  try {
    if (lstatSync(command, { throwIfNoEntry: false })?.isSymbolicLink() !== true)
      return projectRoot;
    realCommand = realpathSync.native(command);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      readFailureLog.record("real-path", error, command);
      return undefined;
    }
    // Guided repair also recognises an incomplete project package with its original dangling link.
    const namesProject = recordingProbe(readFailureLog, (file) => {
      const target = readlinkSync(file);
      const spelling = api.isAbsolute(target) ? target : `${folder}${api.sep}${target}`;
      const root = packageRootOfCliEntry(spelling, platform);
      return root !== undefined && samePackageRoot(root, projectRoot, readFailureLog);
    })(command);
    return namesProject ? projectRoot : undefined;
  }
  const linked = packageRootOfCliEntry(realCommand, platform);
  if (linked === undefined) return undefined;
  // Keep the project spelling when npm links that package to a checkout.
  return samePackageRoot(linked, projectRoot, readFailureLog) ? projectRoot : linked;
}

function samePackageRoot(
  left: string,
  right: string,
  readFailureLog: InstallReadFailureLog,
): boolean {
  return (
    realPathOrSelf(left, readFailureLog, realpathSync.native) ===
    realPathOrSelf(right, readFailureLog, realpathSync.native)
  );
}

/** The package at `root` when npm put it in some `node_modules/@oscharko-dev`, with its install type. */
export function npmPackage(
  root: string,
  platform: NodeJS.Platform,
  readFailureLog: InstallReadFailureLog,
): ShimPackage | undefined {
  const api = pathApiFor(platform);
  const scope = api.dirname(root);
  const inNodeModules =
    folderName(scope, platform) === "@oscharko-dev" &&
    folderName(api.dirname(scope), platform) === "node_modules";
  if (!inNodeModules) return undefined;
  return { root, installType: packageInstallType(root, platform, readFailureLog) };
}

/**
 * A package candidate marked with how npm installed it. An unknown install type is a mark, not a
 * finding: the readable version still counts towards the newest one.
 */
export function withInstallType(
  candidate: InstallCandidate,
  installType: PackageInstallType,
): InstallCandidate {
  if (installType === "project") return { ...candidate, installedAs: "project-bin" };
  if (installType === "unknown") return { ...candidate, installedAs: "unknown-package" };
  return candidate;
}

function shimCandidate(
  folder: string,
  context: InstallInventoryScope,
  pathRole: PathRole,
): InstallCandidate {
  const found = packageForShimFolder(folder, context.platform, context.readFailureLog);
  const probe =
    typeof found === "object" ? probeInventoryPath(found.root, context.readFailureLog) : undefined;
  if (typeof found !== "object" || probe?.kind === "absent") {
    // A portable root on PATH starts its own launcher, `Keiko.exe` on Windows.
    const portable =
      found === "foreign-link"
        ? undefined
        : portableRootCandidate(folder, context, { kind: "path-shim", pathRole });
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
  return withInstallType(
    probe?.kind === "unreadable" ? { ...candidate, finding: "version-unreadable" } : candidate,
    found.installType,
  );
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

function executableProbe(context: InstallInventoryScope): (path: string) => boolean {
  const regular = regularFileProbe(context.readFailureLog);
  if (context.platform === "win32") return regular;
  return recordingProbe(context.readFailureLog, (path) => {
    if (!regular(path)) return false;
    try {
      accessSync(path, constants.X_OK);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EACCES") return false;
      throw error;
    }
  });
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

export function resolvePathFolder(
  folder: string,
  context: InstallInventoryScope,
): string | undefined {
  if (context.platform === "win32" || !folder.split("/").includes("..")) return folder;
  try {
    return realpathSync.native(folder);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      context.readFailureLog.record("real-path", error, folder);
    }
    return undefined;
  }
}

export function collectPathCandidates(context: InstallInventoryScope): InstallSourceResult {
  const parsed = parsePathValue(
    environmentVariableValue(context.env, "PATH", context.platform),
    context.platform,
    (folder) => isExistingDirectory(folder, context.readFailureLog),
  );
  const candidates: InstallCandidate[] = [];
  const skipped: InstallInventorySkip[] = [...parsed.skipped];
  const isFile = executableProbe(context);
  let missedFolder = false;
  for (const { folder: spelling, precededBySkip } of parsed.folders) {
    const folder = resolvePathFolder(spelling, context);
    if (folder === undefined || !isExistingDirectory(folder, context.readFailureLog)) {
      skipped.push(pathSkip("path-entry-missing", spelling));
      missedFolder = true;
      continue;
    }
    if (!hasShim(folder, context.platform, isFile)) continue;
    const pathRole: PathRole = candidates.length === 0 ? "winner" : "shadowed";
    const candidate = shimCandidate(folder, context, pathRole);
    candidates.push({
      ...candidate,
      pathWinnerUncertain: pathRole === "winner" && (missedFolder || precededBySkip === true),
    });
  }
  return { candidates, skipped };
}
