import { lstatSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import { isAbsolute, join, normalize, parse } from "node:path";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import { pathDenialReason } from "../files-deny.js";
import { installationDenialCause } from "../launch-directory.js";
import { recordWorkspaceRootDenied } from "../workspace-root-denial-log.js";
import type { UiStore } from "../store/types.js";
import { deriveRepositoryId } from "./naming.js";

/**
 * True for an absolute, normalized directory whose every path segment is a real directory (no
 * symbolic link or reparse point). Shared by the Local checkout and the folder workspace so both
 * bind exactly the directory the operator registered.
 */
export function isCanonicalLocalRoot(root: string): boolean {
  if (!isAbsolute(root) || normalize(root) !== root) return false;
  let current = parse(root).root;
  for (const segment of root
    .slice(current.length)
    .split(/[\\/]+/u)
    .filter(Boolean)) {
    current = join(current, segment);
    if (lstatSync(current).isSymbolicLink()) return false;
  }
  return statSync(root).isDirectory();
}

// The closed results that say the selected root does not name a reachable directory right now.
// Any other failure is not an answer about that root and propagates.
const UNREACHABLE_PATH_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ENOTDIR",
  "EACCES",
  "EPERM",
  "ELOOP",
  "ENAMETOOLONG",
]);

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

/**
 * The selected root propagates an unexpected failure. A registration never does: an offline
 * network drive or a removed folder among the person's registrations is not this request's
 * directory, so it matches nothing and the request is decided by the others. The outcome stays
 * closed either way, because an unreadable registration can only fail to match.
 */
type IdentityFailure = "propagate" | "no-match";

function directoryIdentity(path: string, onFailure: IdentityFailure): BigIntStats | undefined {
  try {
    const stats = statSync(path, { bigint: true });
    // A zero device or file id is a filesystem that cannot name the directory (FAT, some network
    // shares on Windows); identity proves nothing there, so only the exact spelling can match.
    return stats.isDirectory() && stats.dev !== 0n && stats.ino !== 0n ? stats : undefined;
  } catch (error) {
    if (onFailure === "no-match") return undefined;
    const code = errorCode(error);
    if (code !== undefined && UNREACHABLE_PATH_CODES.has(code)) return undefined;
    throw error;
  }
}

/**
 * True when `root` (the native real path the route resolved) is a directory the operator
 * registered. A registration is the same directory when its spelling matches exactly or when it
 * resolves to the same device and file id: Windows keeps the spelling a person typed or a dialog
 * returned (drive-letter case, 8.3 short names, a mapped or `subst` drive, a junction), while the
 * route always passes the native real path, so string equality alone refused registered checkouts
 * (#4404). Identity, not spelling, is the boundary; `isCanonicalLocalRoot` still decides whether
 * the resolved directory may be bound at all.
 */
export function isRegisteredLocalRoot(
  store: Pick<UiStore, "listProjects">,
  root: string,
  correlationId: string | undefined,
): boolean {
  // Keiko's own folders (its program, an installation payload, its data folders and any folder that
  // holds them) are never a workspace, even when an older Keiko registered one as a project: the
  // same predicate the read surface applies, so a binding, a reselection and a restore cannot
  // admit what Files and Git refuse (#4847).
  if (keikoOwnRootRefused(root, correlationId)) return false;
  const projectPaths = store.listProjects().map((project) => project.path);
  if (projectPaths.includes(root)) return true;
  // Only the native real path the route resolved may be matched by identity; any other spelling
  // of the selected root stays an unregistered request, exactly as before.
  if (!isAbsolute(root) || normalize(root) !== root) return false;
  const rootIdentity = directoryIdentity(root, "propagate");
  if (rootIdentity === undefined) return false;
  return projectPaths.some((path) => {
    const identity = directoryIdentity(path, "no-match");
    return identity?.dev === rootIdentity.dev && identity.ino === rootIdentity.ino;
  });
}

/**
 * True when two paths name the same directory: the same spelling, or the same device and file id.
 * A path that no longer names a reachable directory matches only its own spelling, so a moved or
 * unmounted folder never matches by accident. The one identity rule the registry, the removal of a
 * registration and the managed workspaces share.
 */
export function isSameDirectory(first: string, second: string): boolean {
  return first === second || isSameProvenDirectory(first, second);
}

/** Compares two reachable directories by file identity, even when their spellings match. */
export function isSameProvenDirectory(first: string, second: string): boolean {
  const firstIdentity = directoryIdentity(first, "no-match");
  if (firstIdentity === undefined) return false;
  const secondIdentity = directoryIdentity(second, "no-match");
  return secondIdentity?.dev === firstIdentity.dev && secondIdentity.ino === firstIdentity.ino;
}

/**
 * The repository id of a folder under the name the operating system has on record for it now, which
 * is the spelling a new workspace derives its id from. A folder that does not resolve has none, and
 * its typed spelling never stands in for one.
 */
export function presentRepositoryId(root: string): string | undefined {
  try {
    return deriveRepositoryId(realpathSync.native(root));
  } catch (error) {
    // Whatever the file system answers instead of a name (gone, offline, a drive without names), the
    // folder has no id; a removal of its registration still goes through. Anything else propagates.
    if (errorCode(error) !== undefined) return undefined;
    throw error;
  }
}

/**
 * Whether a root is one of Keiko's own folders (its program, an installation payload, a data folder
 * or a folder that holds one), which no workspace may use (#4847). A refusal is recorded body-free
 * on the workspace-root denial line, with the request's correlation id when the caller has one.
 */
export function keikoOwnRootRefused(root: string, correlationId?: string): boolean {
  const cause = installationDenialCause(root);
  if (cause === undefined) return false;
  recordWorkspaceRootDenied(
    { reason: pathDenialReason(cause), failureKind: "DENIED", errorKind: "authority-denied" },
    { correlationId: correlationId ?? UNKNOWN_CORRELATION_ID },
  );
  return true;
}
