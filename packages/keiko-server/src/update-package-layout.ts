import { existsSync } from "node:fs";
import { posix, win32 } from "node:path";
import type { UpdateInstallMode } from "@oscharko-dev/keiko-contracts";
import { UPDATE_WORK_FOLDER } from "./update-package-activator.js";

/**
 * The global npm installation the running Keiko lives in (ADR-0099, npm updates). Everything the in-app
 * update writes is derived from this one folder, never from npm's configured prefix: a machine may
 * hold several installations, and npm's prefix may name another one than the one that is running.
 */
export interface PackageInstallation {
  readonly packageRoot: string;
  readonly nodeModules: string;
  /** npm's prefix of this installation. */
  readonly prefix: string;
  /** Where the `keiko` command lies. */
  readonly binDir: string;
  /** Keiko's own work folder: staged version, npm cache, activator. */
  readonly work: string;
}

function lastSegmentsAre(
  path: string,
  api: typeof posix,
  segments: readonly string[],
): string | undefined {
  let current = path;
  for (const segment of [...segments].reverse()) {
    if (api.basename(current).toLowerCase() !== segment) return undefined;
    current = api.dirname(current);
  }
  return current;
}

export function packageInstallationAt(
  packageRoot: string,
  platform: NodeJS.Platform = process.platform,
): PackageInstallation | undefined {
  const windows = platform === "win32";
  const api = windows ? win32 : posix;
  if (!api.isAbsolute(packageRoot)) return undefined;
  const nodeModules = lastSegmentsAre(packageRoot, api, ["@oscharko-dev", "keiko"]);
  if (nodeModules === undefined) return undefined;
  const prefix = lastSegmentsAre(
    nodeModules,
    api,
    windows ? ["node_modules"] : ["lib", "node_modules"],
  );
  if (prefix === undefined) return undefined;
  return {
    packageRoot,
    nodeModules,
    prefix,
    binDir: windows ? prefix : api.join(prefix, "bin"),
    work: api.join(nodeModules, UPDATE_WORK_FOLDER),
  };
}

/**
 * On Windows npm's global folder is `<prefix>\\node_modules` with any prefix: `%APPDATA%\\npm` by
 * default, a Node version manager's folder or a folder the company chose otherwise. npm writes the
 * command file into the prefix, which a project's own `node_modules` never has beside it.
 */
export function isWindowsGlobalInstallation(
  { binDir, prefix }: PackageInstallation,
  exists: (path: string) => boolean = existsSync,
): boolean {
  return exists(win32.join(binDir, "keiko.cmd")) && !exists(win32.join(prefix, "package.json"));
}

/**
 * The global installation a running Keiko belongs to, however it was started: npm's own hints in the
 * environment decide whether it may update itself, not whether its folder may be moved.
 */
export function globalInstallationAt(
  packageRoot: string | undefined,
  platform: NodeJS.Platform = process.platform,
): PackageInstallation | undefined {
  if (packageRoot === undefined) return undefined;
  const installation = packageInstallationAt(packageRoot, platform);
  if (installation === undefined || platform !== "win32") return installation;
  return isWindowsGlobalInstallation(installation) ? installation : undefined;
}

/** The npm installation behind an install mode; undefined for every other kind of installation. */
export function npmInstallationOf(
  mode: UpdateInstallMode,
  platform: NodeJS.Platform = process.platform,
): PackageInstallation | undefined {
  if (mode.status !== "supported" || mode.installKind !== "package-manager") return undefined;
  if (mode.packageManager !== "npm" || mode.installRoot === undefined) return undefined;
  return packageInstallationAt(mode.installRoot, platform);
}
