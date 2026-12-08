// ADR-0013 D4 — resolveUiDbPath precedence (mirrors resolveEvidenceDir):
// explicit option → KEIKO_UI_DATA_DIR/keiko-ui.db → homedir()/.keiko/keiko-ui.db.

import { homedir } from "node:os";
import { realpathSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import { containsPath } from "@oscharko-dev/keiko-git";
import { assertSqliteStatePath } from "@oscharko-dev/keiko-security/fs-hardening";
import type { ServerLogSink } from "../observability/index.js";
import { invalidRequest } from "./errors.js";

export const UI_DB_FILENAME = "keiko-ui.db";
export const UI_DB_DIRNAME = ".keiko";

// Containment follows the platform's filesystem identity (case-insensitive on win32 and darwin):
// process.cwd() keeps the drive letter as the shell spelled it, so a byte comparison let a
// differently cased path inside the workspace pass as outside it (#4068 W7).
function isInsideCurrentWorkingDirectory(path: string): boolean {
  return containsPath(resolve(process.cwd()), resolve(path));
}

// The runtime-state exception is the one place a looser comparison would admit a path, so it fails
// closed: the workspace prefix follows the platform's identity, but the `.keiko` segment itself
// must be spelled exactly on darwin (a case-sensitive APFS volume holds `.KEIKO` as another
// directory), and only win32, whose volumes are always case-insensitive, accepts any case.
function isInsideRuntimeStateRoot(path: string, workspaceRoot: string): boolean {
  const root = resolve(workspaceRoot);
  const target = resolve(path);
  if (!containsPath(resolve(root, UI_DB_DIRNAME), target)) return false;
  if (process.platform !== "darwin") return true;
  const rest = target.slice(root.length);
  const stateRoot = `${sep}${UI_DB_DIRNAME}`;
  return rest === stateRoot || rest.startsWith(`${stateRoot}${sep}`);
}

function resolveConfiguredPath(path: string, label: string): string {
  // NUL bypass (CWE-22): path.normalize() leaves NUL bytes intact, so a string like
  // "/safe/path\0/etc/passwd" satisfies the CWD-containment check but open(2) truncates
  // at the NUL and lands on a completely different file. Reject NUL bytes first so the
  // downstream guards reason about the same string the kernel will syscall on. Parity
  // with the fix landed in packages/keiko-memory-vault/src/paths.ts (commit fbb90a88).
  if (path.includes("\0")) {
    throw invalidRequest(`${label} must not contain NUL bytes.`);
  }
  if (!isAbsolute(path)) {
    throw invalidRequest(`${label} must be absolute.`);
  }
  const resolved = normalize(path);
  if (
    isInsideCurrentWorkingDirectory(resolved) &&
    !isInsideRuntimeStateRoot(resolved, process.cwd())
  ) {
    throw invalidRequest(`${label} must not be inside the current workspace.`);
  }
  return resolved;
}

export function resolveUiDbPath(
  explicit: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  sink?: ServerLogSink,
): string {
  if (explicit !== undefined && explicit.length > 0) {
    return checkedUiDbPath(resolveConfiguredPath(explicit, "UI database path"), sink);
  }
  const dir = env.KEIKO_UI_DATA_DIR;
  if (dir !== undefined && dir.length > 0) {
    return checkedUiDbPath(
      join(resolveConfiguredPath(dir, "KEIKO_UI_DATA_DIR"), UI_DB_FILENAME),
      sink,
    );
  }
  return checkedUiDbPath(
    resolveConfiguredPath(defaultUiDbPath(), "Default UI database path"),
    sink,
  );
}

function defaultUiDbPath(): string {
  let home = homedir();
  try {
    home = realpathSync(home);
  } catch {
    throw invalidRequest("Default UI database home is unavailable.");
  }
  return join(home, UI_DB_DIRNAME, UI_DB_FILENAME);
}

function checkedUiDbPath(path: string, sink?: ServerLogSink): string {
  try {
    assertSqliteStatePath(path, { store: "ui", sink });
  } catch {
    throw invalidRequest("UI database state path is unsafe or unavailable.");
  }
  return path;
}

// Why a project folder and Keiko's own UI database may not be used together, or undefined when they
// are apart: a project must not expose the database, and no project lives in the database's folder.
function uiDbProjectOverlap(uiDbPath: string | undefined, projectPath: string): string | undefined {
  if (uiDbPath === undefined || uiDbPath.length === 0) return undefined;
  const resolvedDbPath = resolve(uiDbPath);
  const resolvedProject = resolve(projectPath);
  if (
    containsPath(resolvedProject, resolvedDbPath) &&
    !isInsideRuntimeStateRoot(resolvedDbPath, resolvedProject)
  ) {
    return "UI database path must not be inside a selected project.";
  }
  if (containsPath(dirname(resolvedDbPath), resolvedProject)) {
    return "Selected projects must not be inside the UI database directory.";
  }
  return undefined;
}

/**
 * Whether a folder a person chose overlaps Keiko's own data, so the route that registers it refuses
 * the folder as a denied one the person can replace, never as a malformed request.
 */
export function uiDbOverlapsProject(uiDbPath: string | undefined, projectPath: string): boolean {
  return uiDbProjectOverlap(uiDbPath, projectPath) !== undefined;
}

export function assertUiDbOutsideProject(uiDbPath: string | undefined, projectPath: string): void {
  const overlap = uiDbProjectOverlap(uiDbPath, projectPath);
  if (overlap !== undefined) throw invalidRequest(overlap);
}
