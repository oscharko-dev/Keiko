import { createHash } from "node:crypto";
import { existsSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";

/**
 * Durable CLI activity state that is independent from a workspace's removable runtime state.
 *
 * The path deliberately ignores environment overrides: commands use it while auditing or
 * deleting an operator-selected state tree, so steering it through that tree would defeat the
 * evidence boundary it exists to preserve.
 */
export function resolveCliControlStateDir(
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  if (platform === "win32") {
    return win32.join(home, "AppData", "Local", "Keiko", "control");
  }
  if (platform === "darwin") {
    return join(home, "Library", "Application Support", "Keiko", "control");
  }
  return join(home, ".local", "state", "keiko", "control");
}

/** Stable body-free identity for an operator-selected filesystem target. */
export function cliTargetIdentitySha256(targetDir: string): string {
  return createHash("sha256").update(resolve(targetDir), "utf8").digest("hex");
}

interface ResolvedCliPath {
  readonly canonicalPath: string;
  readonly existingAncestor: string;
}

function canonicalizeWithMissingTail(path: string): ResolvedCliPath {
  let cursor = resolve(path);
  const missing: string[] = [];
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    missing.unshift(basename(cursor));
    cursor = parent;
  }
  const existingAncestor = realpathSync.native(cursor);
  return { canonicalPath: resolve(existingAncestor, ...missing), existingAncestor };
}

function pathForComparison(path: string, platform: NodeJS.Platform): string {
  return platform === "darwin" || platform === "win32" ? path.toLowerCase() : path;
}

function isAtOrBelow(candidate: string, target: string, platform: NodeJS.Platform): boolean {
  const fromTarget = relative(
    pathForComparison(target, platform),
    pathForComparison(candidate, platform),
  );
  return (
    fromTarget === "" ||
    (fromTarget !== ".." && !fromTarget.startsWith(`..${sep}`) && !isAbsolute(fromTarget))
  );
}

/** Canonical containment also covers not-yet-created descendants and filesystem aliases. */
export function cliTargetIsAtOrBelow(candidate: string, target: string): boolean {
  return isAtOrBelow(
    canonicalizeWithMissingTail(candidate).canonicalPath,
    canonicalizeWithMissingTail(target).canonicalPath,
    process.platform,
  );
}

// A candidate that loops, has too long a name or lies beneath a folder we may not search is not
// the target directory; its parents are still compared.
function comparableStat(path: string): BigIntStats | undefined {
  try {
    return statSync(path, { throwIfNoEntry: false, bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || code === "EACCES" || code === "ENAMETOOLONG") return undefined;
    throw error;
  }
}

function matchingDirectoryAncestor(candidate: string, target: string): string | undefined {
  const identity = statSync(target, { throwIfNoEntry: false, bigint: true });
  if (identity === undefined) return undefined;
  let cursor = resolve(candidate);
  for (;;) {
    const stat = comparableStat(cursor);
    if (stat?.dev === identity.dev && stat.ino === identity.ino) return cursor;
    const parent = dirname(cursor);
    if (parent === cursor) return undefined;
    cursor = parent;
  }
}

/** Checks the device and inode of a candidate and its existing ancestors against the target. */
export function cliDirectoryIsWithin(candidate: string, target: string): boolean {
  return matchingDirectoryAncestor(candidate, target) !== undefined;
}

function isPhysicallyAtOrBelow(
  candidate: string,
  target: ResolvedCliPath,
  platform: NodeJS.Platform,
): boolean {
  // Firmlinks and bind mounts can give the same directory distinct canonical spellings.
  // Compare missing descendants relative to their shared existing ancestor.
  const alias = matchingDirectoryAncestor(candidate, target.existingAncestor);
  return (
    alias !== undefined &&
    isAtOrBelow(
      resolve(target.existingAncestor, relative(alias, candidate)),
      target.canonicalPath,
      platform,
    )
  );
}

/** True when either the control state or selected target contains the other. */
export function cliControlStateConflictsWithTarget(
  controlStateDir: string,
  targetDir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const control = canonicalizeWithMissingTail(controlStateDir);
  const target = canonicalizeWithMissingTail(targetDir);
  return (
    isAtOrBelow(control.canonicalPath, target.canonicalPath, platform) ||
    isAtOrBelow(target.canonicalPath, control.canonicalPath, platform) ||
    isPhysicallyAtOrBelow(control.canonicalPath, target, platform) ||
    isPhysicallyAtOrBelow(target.canonicalPath, control, platform)
  );
}
