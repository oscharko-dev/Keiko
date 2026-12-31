import { join } from "node:path";
import { firstLinkOn } from "./launcher-paths.js";
import { loadServer } from "./lazy-modules.js";
import { defaultUiDataDir, inspectStateRoot } from "./state-paths.js";

/** Only the selected installation's default UI state participates in offline maintenance. */
export async function maintainWindowsUndo(stateDir: string, dryRun: boolean): Promise<boolean> {
  if (process.platform !== "win32") return false;
  const ui = defaultUiDataDir(stateDir);
  const local = join(ui, "oc");
  if (firstLinkOn(local) !== undefined) throw new Error("unsafe-undo-state");
  const root = inspectStateRoot(local);
  if (root.status === "absent") return false;
  if (root.status !== "directory") throw new Error("unsafe-undo-state");
  return (await loadServer()).cleanOfflineWindowsUndo(ui, dryRun);
}
