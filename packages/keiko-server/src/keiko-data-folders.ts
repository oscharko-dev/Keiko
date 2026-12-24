// Keiko's own data folders: the runtime state directory (Activity Log, indexes, update state,
// managed checkouts), the UI data directory (the UI database, memory, workspace indexes) and any
// further folder the server composition names. No surface may use such a folder as a workspace
// root or write target, nor any folder that holds one of them: a project that contains Keiko's
// data would let a coding run, a file edit or a Git command reach Keiko's own databases (#4847).
//
// This module only names the folders; `launch-directory.ts` answers containment. `launch-directory.ts` composes it
// into `installationDenialCause`, the one predicate every root check already passes through (the
// Files and Git read surface, project registration, the starting-project choice, restore and the
// Coding Workbench's local binding), so none of them can disagree.
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { resolveRuntimeStateDir } from "@oscharko-dev/keiko-activity-log";

type Env = Readonly<Record<string, string | undefined>>;

// The folders the server composition announced (its runtime state directory and the folder of its
// UI database). Replaced, never merged, by each composition, so a later composition in the same
// process never inherits an earlier one's folders.
let announcedFolders: readonly string[] = [];

/** Names the data folders of the running composition. Relative or empty entries are ignored. */
export function announceKeikoDataFolders(folders: readonly (string | undefined)[]): void {
  announcedFolders = folders.filter(
    (folder): folder is string => folder !== undefined && folder !== "" && isAbsolute(folder),
  );
}

// The system's own name of a folder, or its spelling while it does not exist yet.
function namedFolder(folder: string): string {
  try {
    return realpathSync.native(folder);
  } catch {
    return resolve(folder);
  }
}

/**
 * The folder of the UI database, when it is a data folder of its own: it also holds the gateway
 * configuration, memory and the managed checkouts. The home folder, or a folder that holds it, is
 * the person's and never becomes one, or every folder they own would be refused; the database file
 * itself stays guarded where a project is registered or seeded.
 */
export function uiDatabaseFolder(uiDbPath: string, home: string = homedir()): string | undefined {
  const folder = dirname(uiDbPath);
  const toHome = relative(namedFolder(folder), namedFolder(home));
  const holdsHome = toHome !== ".." && !toHome.startsWith(`..${sep}`) && !isAbsolute(toHome);
  return holdsHome ? undefined : folder;
}

function configuredFolder(value: string | undefined, cwd: string): string | undefined {
  if (value === undefined || value === "") return undefined;
  return isAbsolute(value) ? value : resolve(cwd, value);
}

// The folders the environment alone names, so a check made before (or without) a composition still
// knows them: the runtime state directory the CLI resolves (`KEIKO_STATE_DIR`, else
// `<cwd>/.keiko`), the UI data directory (`KEIKO_UI_DATA_DIR`, else `~/.keiko`) and the memory
// folder (`KEIKO_MEMORY_DIR`).
function environmentFolders(env: Env, cwd: string): string[] {
  const folders = [resolveRuntimeStateDir(env, cwd)];
  folders.push(configuredFolder(env.KEIKO_UI_DATA_DIR, cwd) ?? join(homedir(), ".keiko"));
  const memory = configuredFolder(env.KEIKO_MEMORY_DIR, cwd);
  if (memory !== undefined) folders.push(memory);
  return folders;
}

/** Every data folder of the running Keiko, announced and derived, without duplicates. */
export function keikoDataFolders(env: Env = process.env, cwd: string = process.cwd()): string[] {
  return [
    ...new Set([...announcedFolders, ...environmentFolders(env, cwd)].map((f) => resolve(f))),
  ];
}
