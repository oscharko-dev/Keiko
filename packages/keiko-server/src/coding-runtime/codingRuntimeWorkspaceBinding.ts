import { privateWorkspaceId } from "./runtimeIdentifiers.js";
import { createHash } from "node:crypto";
import type { BoundWorkspaceView, WorkspaceLifecycleService } from "../task-workspace/types.js";
import type { CodingRuntimeSnapshot } from "./codingRuntimeSnapshotStore.js";

/** Durable workspace identity captured when the run is admitted. */
export function runtimeWorkspaceBindingFacts(
  workspace: BoundWorkspaceView,
): Pick<CodingRuntimeSnapshot, "workspaceId" | "bindingDigest" | "workspaceDigest"> {
  return {
    workspaceId: privateWorkspaceId(workspace.instance.workspaceId),
    bindingDigest: digest(workspace.instance.workspaceId),
    workspaceDigest: digest(workspace.binding.activeRoot),
  };
}

/** Re-proves the original workspace from a run snapshot and its durable identity. */
export function boundSnapshotWorkspace(
  snapshot: CodingRuntimeSnapshot,
  lifecycle: Pick<WorkspaceLifecycleService, "getBoundWorkspace">,
  historicalWorkspaceId?: string,
): BoundWorkspaceView | undefined {
  const workspaceId = snapshot.workspaceId ?? historicalWorkspaceId;
  if (workspaceId === undefined || digest(workspaceId) !== snapshot.bindingDigest) return undefined;
  const proven = lifecycle.getBoundWorkspace?.(workspaceId, snapshot.runId);
  return proven?.binding.workspaceId === workspaceId &&
    digest(proven.binding.activeRoot) === snapshot.workspaceDigest
    ? proven
    : undefined;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
