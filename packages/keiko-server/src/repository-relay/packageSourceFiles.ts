import { lstatSync, readFileSync } from "node:fs";
import { posix, win32 } from "node:path";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "../diagnostics-log.js";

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
  /** The Node executable Keiko runs on; npm's default global prefix derives from it. */
  readonly execPath: string;
}

/**
 * A configuration file that exists but cannot be used: not a regular file (a symbolic link is not
 * followed), larger than the cap, or unreadable. Its source is refused, never treated as absent,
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

/** Whether a file-system error only means the file is not there: the tool's default applies. */
function isAbsence(error: unknown): boolean {
  const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * The production reader: a regular file up to the size cap, read as UTF-8. An absent file is an
 * ordinary state. Any other file is refused, as the run's own settings reader refuses it, and a
 * failure to read one is reported body-free under `correlationId`.
 */
export function packageSourceFileReader(correlationId?: string): PackageSourceFileReader {
  return (path) => {
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.size > PACKAGE_SOURCE_FILE_MAX_BYTES)
        return REFUSED_PACKAGE_SOURCE_FILE;
      return readFileSync(path, "utf8");
    } catch (error) {
      if (isAbsence(error)) return undefined;
      emitPackageSourceReadFailure(correlationId, error);
      return REFUSED_PACKAGE_SOURCE_FILE;
    }
  };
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
export function npmUserConfigPath(location: PackageSourceLocation): string {
  return (
    packageSourceEnvValue(location.env, "npm_config_userconfig") ??
    pathJoin(location.platform, location.realHome, ".npmrc")
  );
}

/** npm's global prefix: `npm_config_prefix`, or the folder the Node executable is installed in. */
function npmPrefix(location: PackageSourceLocation): string {
  const configured = packageSourceEnvValue(location.env, "npm_config_prefix");
  if (configured !== undefined) return configured;
  const binDir = pathDirname(location.platform, location.execPath);
  return location.platform === "win32" ? binDir : pathDirname(location.platform, binDir);
}

/** npm's global configuration: `npm_config_globalconfig`, or `<prefix>/etc/npmrc`. */
export function npmGlobalConfigPath(location: PackageSourceLocation): string {
  return (
    packageSourceEnvValue(location.env, "npm_config_globalconfig") ??
    pathJoin(location.platform, npmPrefix(location), "etc", "npmrc")
  );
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

/** Resolve both settings before reading either file, including for a native run. */
export function operatorNpmConfig(
  location: PackageSourceLocation,
): PackageSourceLocation | undefined {
  const user = absolutePackageConfigPath(npmUserConfigPath(location), location);
  const global = absolutePackageConfigPath(npmGlobalConfigPath(location), location);
  if (user === undefined || global === undefined) return undefined;
  return { ...location, env: { npm_config_userconfig: user, npm_config_globalconfig: global } };
}

export interface NpmConfigFiles {
  /** Where npm reads the user configuration; the file may not exist. */
  readonly userPath: string | undefined;
  readonly user: string | undefined;
  readonly global: string | undefined;
  /** How many of the two files exist but were refused; their registry is then unknown. */
  readonly refused: number;
}

export function readNpmConfigFiles(
  location: PackageSourceLocation,
  read: PackageSourceFileReader = readPackageSourceFile,
): NpmConfigFiles {
  const resolved = operatorNpmConfig(location);
  if (resolved === undefined)
    return { userPath: undefined, user: undefined, global: undefined, refused: 1 };
  const userPath = npmUserConfigPath(resolved);
  const user = read(userPath);
  const global = read(npmGlobalConfigPath(resolved));
  return {
    userPath,
    user: isRefusedFile(user) ? undefined : user,
    global: isRefusedFile(global) ? undefined : global,
    refused: [user, global].filter(isRefusedFile).length,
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
