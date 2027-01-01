import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
  type BigIntStats,
} from "node:fs";
import { basename, dirname, join, posix, win32 } from "node:path";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "../diagnostics-log.js";
import { isWindowsOrdinaryPathComponent } from "../windowsHostPath.js";
import { npmConfigEntries } from "./npmConfigText.js";

/**
 * Where the person's and the administrator's package-manager configuration lives (#4877). Keiko
 * reads these files itself, host-side, to learn which registry or index every package path must
 * use: npm's user and global config, pip's and uv's user and system config. The paths follow each
 * tool's own lookup, so a file the person's own `npm`, `pip` or `uv` reads is the file Keiko reads.
 *
 * A project file (a workspace `.npmrc`, `pip.conf` or `uv.toml`) is never a source: a repository
 * cannot choose where Keiko or a run sends a credential.
 */

/** Largest configuration file read; a larger one is treated as unreadable rather than truncated. */
export const PACKAGE_SOURCE_FILE_MAX_BYTES = 262_144;

export type PackageSourceEnv = Readonly<Record<string, string | undefined>>;

export interface PackageSourceLocation {
  /** The person's real home directory; only Keiko reads it. */
  readonly realHome: string;
  /** Keiko's own process environment. */
  readonly env: PackageSourceEnv;
  readonly platform: NodeJS.Platform;
  /** The Node executable Keiko runs on, used when npm has no configured prefix. */
  readonly execPath: string;
}

/**
 * A configuration file that exists but cannot be used: outside the approved directory,
 * non-regular, too large or unreadable. Its source is refused, never treated as absent,
 * so a path never falls back to a public registry because the person's own file could not be read.
 */
export interface RefusedPackageSourceFile {
  readonly refused: true;
}

export const REFUSED_PACKAGE_SOURCE_FILE: RefusedPackageSourceFile = Object.freeze({
  refused: true,
});

/** Reads one configuration file: its text, undefined when it is absent, or refused. */
export type PackageSourceFileReader = (
  path: string,
) => string | undefined | RefusedPackageSourceFile;

function isRefusedFile(
  read: string | undefined | RefusedPackageSourceFile,
): read is RefusedPackageSourceFile {
  return typeof read === "object";
}

// A linked profile must be selected by the operator inside the settings directory. A checkout
// cannot supply the source or its target. A sibling profile keeps the tool's own name and a suffix.
function protectedDirectory(parent: string, link: BigIntStats, folder: BigIntStats): boolean {
  if (realpathSync(parent) !== parent || !folder.isDirectory()) return false;
  const uid = process.getuid?.();
  if (uid === undefined || (folder.uid !== BigInt(uid) && folder.uid !== 0n)) return false;
  return link.uid === folder.uid && (folder.mode & 0o022n) === 0n;
}

function outsideCheckout(parent: string): boolean {
  for (let dir = parent; ; dir = dirname(dir)) {
    if (lstatSync(join(dir, ".git"), { throwIfNoEntry: false }) !== undefined) return false;
    if (dir === dirname(dir)) return true;
  }
}

function trustedProfile(path: string, link: BigIntStats, folder: BigIntStats): string | undefined {
  const parent = dirname(path);
  if (!protectedDirectory(parent, link, folder) || !outsideCheckout(parent)) return undefined;
  const target = readlinkSync(path);
  const name = basename(target);
  if (!name.startsWith(`${basename(path)}.`) || name === `${basename(path)}.`) return undefined;
  const sibling = join(parent, name);
  if (target !== name && target !== sibling) return undefined;
  return sibling;
}

function sameSource(before: BigIntStats, after: BigIntStats): boolean {
  return (
    before.ino !== 0n &&
    before.ino === after.ino &&
    before.dev === after.dev &&
    before.size === after.size &&
    before.ctimeNs === after.ctimeNs &&
    before.mtimeNs === after.mtimeNs
  );
}

function boundedText(fd: number, file: BigIntStats): string | RefusedPackageSourceFile {
  const buffer = Buffer.alloc(Number(file.size) + 1);
  let length = 0;
  while (length < buffer.length) {
    const bytes = readSync(fd, buffer, length, buffer.length - length, length);
    if (bytes === 0) break;
    length += bytes;
  }
  return length === Number(file.size) && sameSource(file, fstatSync(fd, { bigint: true }))
    ? buffer.toString("utf8", 0, length)
    : REFUSED_PACKAGE_SOURCE_FILE;
}

function privateProfile(file: BigIntStats, entry: BigIntStats): boolean {
  return file.uid === entry.uid && file.nlink === 1n && (file.mode & 0o077n) === 0n;
}

function readBoundSource(target: string, file: BigIntStats): string | RefusedPackageSourceFile {
  if (!file.isFile() || file.size > BigInt(PACKAGE_SOURCE_FILE_MAX_BYTES))
    return REFUSED_PACKAGE_SOURCE_FILE;
  const { O_NONBLOCK, O_NOFOLLOW } = constants as {
    readonly O_NONBLOCK?: number;
    readonly O_NOFOLLOW?: number;
  };
  const flags = constants.O_RDONLY | (O_NONBLOCK ?? 0) | (O_NOFOLLOW ?? 0);
  const fd = openSync(target, flags);
  try {
    if (!sameSource(file, fstatSync(fd, { bigint: true }))) return REFUSED_PACKAGE_SOURCE_FILE;
    const text = boundedText(fd, file);
    if (!sameSource(file, lstatSync(target, { bigint: true }))) return REFUSED_PACKAGE_SOURCE_FILE;
    return text;
  } finally {
    closeSync(fd);
  }
}

function readAdmittedSource(path: string, entry: BigIntStats): string | RefusedPackageSourceFile {
  if (!entry.isSymbolicLink()) return readBoundSource(path, entry);
  const parent = dirname(path);
  const folder = lstatSync(parent, { bigint: true });
  const target = trustedProfile(path, entry, folder);
  if (target === undefined) return REFUSED_PACKAGE_SOURCE_FILE;
  const file = lstatSync(target, { bigint: true });
  if (!privateProfile(file, entry)) return REFUSED_PACKAGE_SOURCE_FILE;
  const text = readBoundSource(target, file);
  if (!sameSource(entry, lstatSync(path, { bigint: true }))) return REFUSED_PACKAGE_SOURCE_FILE;
  if (!sameSource(folder, lstatSync(parent, { bigint: true }))) return REFUSED_PACKAGE_SOURCE_FILE;
  return text;
}

/** Only an absent initial entry enables a tool default. A failed target stays refused. */
export function readPackageSettings(
  path: string,
  reportFailure: (error: unknown) => void,
  purpose: "discovery" | "settings" | "master" = "discovery",
): ReturnType<PackageSourceFileReader> {
  let entry: BigIntStats;
  try {
    entry = lstatSync(path, { bigint: true });
  } catch (error) {
    const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
    if (code === "ENOENT" || (purpose === "discovery" && code === "ENOTDIR")) return undefined;
    reportFailure(error);
    return REFUSED_PACKAGE_SOURCE_FILE;
  }
  try {
    if (entry.isSymbolicLink() && purpose === "master") return REFUSED_PACKAGE_SOURCE_FILE;
    return readAdmittedSource(path, entry);
  } catch (error) {
    reportFailure(error);
    return REFUSED_PACKAGE_SOURCE_FILE;
  }
}

export function packageSourceFileReader(correlationId?: string): PackageSourceFileReader {
  return (path) =>
    readPackageSettings(path, (error) => {
      emitPackageSourceReadFailure(correlationId, error);
    });
}

function emitPackageSourceReadFailure(correlationId: string | undefined, error: unknown): void {
  emitServerDiagnostic(
    undefined,
    serverDiagnosticFromError({
      correlationId: correlationId ?? UNKNOWN_CORRELATION_ID,
      operation: "package-source.read",
      source: "package-source.read",
      error,
      redact: () => "package-source-unreadable",
    }),
  );
}

/** The reader for callers without a correlation of their own. */
export const readPackageSourceFile: PackageSourceFileReader = packageSourceFileReader();

/**
 * An environment value by name. npm treats `npm_config_*` names case-insensitively and Windows
 * environments are case-insensitive, so an exact match wins and any other spelling is accepted.
 */
export function packageSourceEnvValue(env: PackageSourceEnv, name: string): string | undefined {
  const exact = env[name];
  if (exact !== undefined && exact.trim() !== "") return exact.trim();
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower && value !== undefined && value.trim() !== "")
      return value.trim();
  }
  return undefined;
}

function pathJoin(platform: NodeJS.Platform, ...segments: string[]): string {
  return platform === "win32" ? win32.join(...segments) : posix.join(...segments);
}

function pathDirname(platform: NodeJS.Platform, path: string): string {
  return platform === "win32" ? win32.dirname(path) : posix.dirname(path);
}

/** npm's user configuration: `npm_config_userconfig`, or `~/.npmrc`. */
export function npmUserConfigPath(location: PackageSourceLocation): string | undefined {
  const configured = packageSourceEnvValue(location.env, "npm_config_userconfig");
  return configured === undefined
    ? checkedNpmPath(pathJoin(location.platform, location.realHome, ".npmrc"), location)
    : npmPath(configured, location);
}

function ordinaryShareComponent(part: string): boolean {
  return (
    part !== "" &&
    !part.endsWith(".") &&
    !part.endsWith(" ") &&
    !part.includes("\0") &&
    !/[?*"<>\r\n|]/u.test(part) &&
    isWindowsOrdinaryPathComponent(part)
  );
}

/** An ordinary redirected profile share. Device namespaces cannot name an npm installation. */
export function isWindowsNpmShare(value: string): boolean {
  const path = value.replaceAll("/", "\\");
  if (!path.startsWith("\\\\")) return false;
  const parts = path.slice(2).split("\\");
  if (parts.at(-1) === "") parts.pop();
  return parts.length >= 2 && parts.every(ordinaryShareComponent);
}

// Only operator directory settings can contribute to a path copied into npm's
// private environment. A credential or an arbitrary process variable cannot.
const PROFILE_FOLDERS: ReadonlySet<string> = new Set([
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "XDG_CONFIG_HOME",
]);

function npmProfileFolder(
  name: string,
  location: PackageSourceLocation,
  optional: boolean,
): string | undefined {
  const windows = location.platform === "win32";
  const key = windows ? name.toUpperCase() : name;
  if (!PROFILE_FOLDERS.has(key)) return undefined;
  const value = windows ? windowsFolder(location, key) : location.env[key];
  if (value === undefined && optional) return "";
  if (!value || value.includes("${")) return undefined;
  return checkedNpmPath(value, location);
}

// npm resolves references once. An escaped, malformed or unresolved placeholder
// must be refused before normalization could erase the evidence with a "..".
function expandNpmPath(path: string, location: PackageSourceLocation): string | undefined {
  if (!path.includes("${")) return path;
  let remaining = PACKAGE_SOURCE_FILE_MAX_BYTES;
  const expanded = path.replace(
    /(?<!\\)(\\*)\$\{([A-Za-z_]\w*)(\?)?\}/gu,
    (match: string, escapes: string, name: string, optional: string | undefined) => {
      if (escapes.length % 2 === 1) return match;
      const value = npmProfileFolder(name, location, optional === "?");
      if (value === undefined || value.length > remaining) return match;
      remaining -= value.length;
      return escapes.slice(escapes.length / 2) + value;
    },
  );
  return expanded.includes("${") ? undefined : expanded;
}

function npmPath(path: string, location: PackageSourceLocation): string | undefined {
  const expanded = expandNpmPath(path, location);
  return expanded === undefined ? undefined : checkedNpmPath(expanded, location);
}

function checkedNpmPath(path: string, location: PackageSourceLocation): string | undefined {
  const absolute = absolutePackageConfigPath(path, location);
  if (location.platform === "win32" && absolute?.startsWith("\\\\") && !isWindowsNpmShare(absolute))
    return undefined;
  return absolute;
}

// npm 11's Windows distribution sets its prefix to %APPDATA%\npm. Resolve the profile
// before joining the suffix so a drive-relative folder or incomplete share cannot become absolute.
function defaultNpmPrefix(location: PackageSourceLocation): string | undefined {
  if (location.platform === "win32") {
    const roaming = windowsFolder(location, "APPDATA");
    if (roaming !== undefined) {
      const folder = npmProfileFolder("APPDATA", location, false);
      return folder === undefined ? undefined : win32.join(folder, "npm");
    }
  }
  const binDir = pathDirname(location.platform, location.execPath);
  const base = location.platform === "win32" ? binDir : posix.dirname(binDir);
  const prefix = location.env.PREFIX;
  return prefix ? npmPath(prefix, location) : checkedNpmPath(base, location);
}

/** npm reads user settings before locating its global file. Environment wins per key. */
export function npmGlobalConfigPath(
  location: PackageSourceLocation,
  user?: string,
): string | undefined {
  const entries = new Map(npmConfigEntries(user ?? ""));
  const global =
    packageSourceEnvValue(location.env, "npm_config_globalconfig") ??
    entries.get("globalconfig")?.trim();
  if (global !== undefined) return npmPath(global, location);
  const configured =
    packageSourceEnvValue(location.env, "npm_config_prefix") ?? entries.get("prefix")?.trim();
  const prefix =
    configured === undefined ? defaultNpmPrefix(location) : npmPath(configured, location);
  return prefix === undefined ? undefined : pathJoin(location.platform, prefix, "etc", "npmrc");
}

// The launch directory can be a checkout. Only a fixed host path or an explicit home
// reference can name operator configuration, including on Windows after a drive change.
function absolutePackageConfigPath(
  path: string,
  location: PackageSourceLocation,
): string | undefined {
  const windows = location.platform === "win32";
  const paths = windows ? win32 : posix;
  const fromHome = path.startsWith("~/") || (windows && path.startsWith("~\\"));
  const absolute = fromHome ? paths.join(location.realHome, path.slice(2)) : paths.normalize(path);
  if (!paths.isAbsolute(absolute) || absolute.includes("\0") || absolute.includes("${"))
    return undefined;
  if (windows && paths.parse(absolute).root.length < 3) return undefined;
  return absolute;
}

export interface NpmConfigFiles {
  /** Where npm reads the user configuration; the file may not exist. */
  readonly userPath: string | undefined;
  /** The global configuration selected from the same user file and environment. */
  readonly globalPath: string | undefined;
  readonly user: string | undefined;
  readonly global: string | undefined;
  /** How many of the two files exist but were refused; their registry is then unknown. */
  readonly refused: number;
}

const REFUSED_NPM_FILES: NpmConfigFiles = Object.freeze({
  userPath: undefined,
  globalPath: undefined,
  user: undefined,
  global: undefined,
  refused: 1,
});

export function readNpmConfigFiles(
  location: PackageSourceLocation,
  read: PackageSourceFileReader = readPackageSourceFile,
  readUser: PackageSourceFileReader = read,
): NpmConfigFiles {
  const userPath = npmUserConfigPath(location);
  // Reject ambiguous operator paths before either reader can access the launch directory.
  const initial = npmGlobalConfigPath(location);
  if (userPath === undefined || initial === undefined) return REFUSED_NPM_FILES;
  const user = readUser(userPath);
  if (isRefusedFile(user)) return REFUSED_NPM_FILES;
  const globalPath = user === undefined ? initial : npmGlobalConfigPath(location, user);
  if (globalPath === undefined) return REFUSED_NPM_FILES;
  const global = read(globalPath);
  return {
    userPath,
    globalPath,
    user,
    global: isRefusedFile(global) ? undefined : global,
    refused: isRefusedFile(global) ? 1 : 0,
  };
}

function xdgConfigHome(location: PackageSourceLocation): string {
  return (
    packageSourceEnvValue(location.env, "XDG_CONFIG_HOME") ??
    pathJoin(location.platform, location.realHome, ".config")
  );
}

function windowsFolder(location: PackageSourceLocation, name: string): string | undefined {
  return packageSourceEnvValue(location.env, name);
}

function windowsPipFiles(location: PackageSourceLocation): readonly (string | undefined)[] {
  const programData = windowsFolder(location, "PROGRAMDATA");
  const appData = windowsFolder(location, "APPDATA");
  return [
    programData === undefined ? undefined : win32.join(programData, "pip", "pip.ini"),
    win32.join(location.realHome, "pip", "pip.ini"),
    appData === undefined ? undefined : win32.join(appData, "pip", "pip.ini"),
  ];
}

function posixPipFiles(location: PackageSourceLocation): readonly string[] {
  const home = location.realHome;
  const system =
    location.platform === "darwin"
      ? ["/Library/Application Support/pip/pip.conf"]
      : ["/etc/xdg/pip/pip.conf", "/etc/pip.conf"];
  const user =
    location.platform === "darwin"
      ? [
          posix.join(home, ".pip", "pip.conf"),
          posix.join(xdgConfigHome(location), "pip", "pip.conf"),
          posix.join(home, "Library", "Application Support", "pip", "pip.conf"),
        ]
      : [
          posix.join(home, ".pip", "pip.conf"),
          posix.join(xdgConfigHome(location), "pip", "pip.conf"),
        ];
  return [...system, ...user];
}

/**
 * pip's configuration files in pip's own order of precedence, lowest first: system, then user
 * (legacy, then current), then `PIP_CONFIG_FILE`. A later file overrides an earlier one per key.
 */
export function pipConfigPaths(location: PackageSourceLocation): readonly string[] {
  const files = location.platform === "win32" ? windowsPipFiles(location) : posixPipFiles(location);
  const explicit = packageSourceEnvValue(location.env, "PIP_CONFIG_FILE");
  return [...files, explicit].filter((path): path is string => path !== undefined);
}

/**
 * uv's configuration files, lowest precedence first: system, then user. `UV_CONFIG_FILE` replaces
 * both, as it does for uv itself.
 */
export function uvConfigPaths(location: PackageSourceLocation): readonly string[] {
  const explicit = packageSourceEnvValue(location.env, "UV_CONFIG_FILE");
  if (explicit !== undefined) return [explicit];
  if (location.platform === "win32") {
    const programData = windowsFolder(location, "PROGRAMDATA");
    const appData = windowsFolder(location, "APPDATA");
    return [
      programData === undefined ? undefined : win32.join(programData, "uv", "uv.toml"),
      appData === undefined ? undefined : win32.join(appData, "uv", "uv.toml"),
    ].filter((path): path is string => path !== undefined);
  }
  return ["/etc/uv/uv.toml", posix.join(xdgConfigHome(location), "uv", "uv.toml")];
}

export interface PythonConfigFiles {
  /** The texts of the pip files that exist, lowest precedence first. */
  readonly pip: readonly string[];
  /** The texts of the uv files that exist, lowest precedence first. */
  readonly uv: readonly string[];
  /** How many files exist but were refused; the indexes they may name are then unknown. */
  readonly refused: number;
}

export function readPythonConfigFiles(
  location: PackageSourceLocation,
  read: PackageSourceFileReader = readPackageSourceFile,
): PythonConfigFiles {
  const readSource: PackageSourceFileReader = (path) => {
    const absolute = absolutePackageConfigPath(path, location);
    return absolute === undefined ? REFUSED_PACKAGE_SOURCE_FILE : read(absolute);
  };
  const pip = pipConfigPaths(location).map(readSource);
  const uv = uvConfigPaths(location).map(readSource);
  const texts = (reads: readonly (string | undefined | RefusedPackageSourceFile)[]): string[] =>
    reads.filter((text): text is string => typeof text === "string");
  return {
    pip: texts(pip),
    uv: texts(uv),
    refused: [...pip, ...uv].filter(isRefusedFile).length,
  };
}
