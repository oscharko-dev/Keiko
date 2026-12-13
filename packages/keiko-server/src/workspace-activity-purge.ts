// A Workbench's safe activity belongs to the workspace binding it was recorded in. It ends exactly
// when that binding changes: the Workbench's pointer store reports every change from inside the
// one write that committed it (`task-workspace/active-store.ts`), whichever path made it (a
// selection, a switch, a pause or clear of the selected workspace, a repair, a reconciliation or a
// cleanup). A refused or failed write, a write that leaves the binding as it was, and a write of
// another, concurrent request never end it. This is a post-write effect, independent of the
// server's write guard (`workspace-write-guard.ts`).
import type { CodingSafeActivityProjection } from "./coding-runtime/codingSafeActivityProjection.js";
import type { WorkspaceLifecycleService } from "./task-workspace/types.js";

export function activityAwareWorkspaceLifecycle(
  lifecycle: WorkspaceLifecycleService | undefined,
  projection: CodingSafeActivityProjection | undefined,
): WorkspaceLifecycleService | undefined {
  if (lifecycle === undefined || projection === undefined) return lifecycle;
  lifecycle.onBindingChange(() => {
    projection.purgeAll("workspace-switch");
  });
  return lifecycle;
}
