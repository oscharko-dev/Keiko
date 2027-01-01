import { isAbsolute, join, relative } from "node:path";
import { firstLinkOn } from "./launcher-paths.js";
import { loadServer } from "./lazy-modules.js";
import { defaultUiDataDir, inspectStateRoot } from "./state-paths.js";

/** Where a deep Windows installation keeps its Undo runs, as the person can open it. */
export const WINDOWS_UNDO_FOLDER = String.raw`%LOCALAPPDATA%\Koc`;

/** The guide's address: an installed Keiko carries no docs folder. */
export const WINDOWS_UNDO_GUIDE =
  "https://github.com/oscharko-dev/Keiko/blob/dev/docs/troubleshooting/coding-workbench-undo-path-too-long.md";

/** `left` names data that could not be removed; the command goes on with everything else. */
export type WindowsUndoMaintenance = "none" | "cleaned" | "left";

/** Only the selected installation's default UI state participates in offline maintenance. */
export async function maintainWindowsUndo(
  stateDir: string,
  dryRun: boolean,
  correlationId?: string,
): Promise<WindowsUndoMaintenance> {
  if (process.platform !== "win32") return "none";
  const ui = defaultUiDataDir(stateDir);
  const local = join(ui, "oc");
  // A linked folder is never followed, so its data is not this command's to remove.
  if (firstLinkOn(local) !== undefined) return "left";
  const root = inspectStateRoot(local);
  if (root.status === "absent") return "none";
  if (root.status !== "directory") return "left";
  return cleaned(ui, dryRun, correlationId);
}

/**
 * Whether the person's own data folder (`KEIKO_UI_DATA_DIR`) has such runs. That folder is theirs, so
 * no uninstall touches it or its runs; the command only says that they are there.
 */
export async function windowsUndoOfOwnFolder(
  stateDir: string,
  own: string | undefined,
  correlationId?: string,
): Promise<boolean> {
  if (process.platform !== "win32" || own === undefined || !isAbsolute(own)) return false;
  if (relative(defaultUiDataDir(stateDir), own) === "") return false;
  return (await cleaned(own, true, correlationId)) !== "none";
}

async function cleaned(
  ui: string,
  dryRun: boolean,
  correlationId: string | undefined,
): Promise<WindowsUndoMaintenance> {
  try {
    const { cleanOfflineWindowsUndo } = await loadServer();
    return (await cleanOfflineWindowsUndo(ui, dryRun, correlationId)) ? "cleaned" : "none";
  } catch {
    // The server recorded its refusal with the reason. If the server itself cannot be loaded, nothing
    // was touched and nothing is recorded; in both cases the command says what stays and where.
    return "left";
  }
}
