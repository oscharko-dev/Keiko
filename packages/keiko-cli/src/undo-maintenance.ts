import { isAbsolute, join, relative } from "node:path";
import { firstLinkOn } from "./launcher-paths.js";
import { loadServer } from "./lazy-modules.js";
import { defaultUiDataDir, inspectStateRoot } from "./state-paths.js";

/** Where a deep Windows installation keeps its Undo runs, as the person can open it. */
export const WINDOWS_UNDO_FOLDER = String.raw`%LOCALAPPDATA%\Koc`;

/** `left` names data that could not be removed; the command goes on with everything else. */
export type WindowsUndoMaintenance = "none" | "cleaned" | "left";

/** Only the selected installation's default UI state participates in offline maintenance. */
export async function maintainWindowsUndo(
  stateDir: string,
  dryRun: boolean,
): Promise<WindowsUndoMaintenance> {
  if (process.platform !== "win32") return "none";
  const ui = defaultUiDataDir(stateDir);
  const local = join(ui, "oc");
  // A linked folder is never followed, so its data is not this command's to remove.
  if (firstLinkOn(local) !== undefined) return "left";
  const root = inspectStateRoot(local);
  if (root.status === "absent") return "none";
  if (root.status !== "directory") return "left";
  return cleaned(ui, dryRun);
}

/**
 * Whether the person's own data folder (`KEIKO_UI_DATA_DIR`) has such runs. That folder is theirs and
 * no uninstall touches it; its next start removes what no run needs.
 */
export async function windowsUndoOfOwnFolder(
  stateDir: string,
  own: string | undefined,
): Promise<boolean> {
  if (process.platform !== "win32" || own === undefined || !isAbsolute(own)) return false;
  if (relative(defaultUiDataDir(stateDir), own) === "") return false;
  return (await cleaned(own, true)) !== "none";
}

async function cleaned(ui: string, dryRun: boolean): Promise<WindowsUndoMaintenance> {
  try {
    return (await (await loadServer()).cleanOfflineWindowsUndo(ui, dryRun)) ? "cleaned" : "none";
  } catch {
    // The server recorded the refusal with its reason; the command says what stayed and where.
    return "left";
  }
}
