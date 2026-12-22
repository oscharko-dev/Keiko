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

/** The npm installation behind an install mode; undefined for every other kind of installation. */
export function npmInstallationOf(
  mode: UpdateInstallMode,
  platform: NodeJS.Platform = process.platform,
): PackageInstallation | undefined {
  if (mode.status !== "supported" || mode.installKind !== "package-manager") return undefined;
  if (mode.packageManager !== "npm" || mode.installRoot === undefined) return undefined;
  return packageInstallationAt(mode.installRoot, platform);
}
