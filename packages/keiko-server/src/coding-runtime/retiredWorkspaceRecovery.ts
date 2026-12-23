import { createHash } from "node:crypto";
import type { ActiveWorkspaceView } from "../task-workspace/types.js";
import type { CodingRuntimeRunStore, CodingRuntimeSnapshot } from "./codingRuntimeSnapshotStore.js";

type RetiredRecoveryLedger = Pick<
  CodingRuntimeRunStore,
  "hasRecoveryFromSlot" | "workspaceRecovery" | "workbenchSlotOf"
>;

/**
 * An interrupted window above the new limit has no view of its own. Only offer its recovery on the
 * exact checkout selected in this otherwise idle window.
 *
 * Every status and readiness question of an idle window comes through here, and `readActive` proves
 * the selected checkout on disk again. So the ledger is asked first, which nearly always ends this.
 */
export function retiredWorkspaceRecovery(
  runs: RetiredRecoveryLedger | undefined,
  readActive: () => ActiveWorkspaceView | undefined,
  limit: number,
): CodingRuntimeSnapshot | undefined {
  if (runs?.hasRecoveryFromSlot(limit) !== true) return undefined;
  const active = readActive();
  if (active === undefined) return undefined;
  const recovery = runs.workspaceRecovery(
    createHash("sha256").update(active.binding.activeRoot, "utf8").digest("hex"),
  );
  if (recovery === undefined) return undefined;
  const slot = runs.workbenchSlotOf(recovery.runId);
  return slot !== undefined && slot >= limit ? recovery : undefined;
}
