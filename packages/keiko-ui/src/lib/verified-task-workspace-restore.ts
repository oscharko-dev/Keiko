// Fail-closed restore of the active task-workspace binding a page load finds.
//
// The desktop shell restores the binding at first paint, so this module stays in the first-load
// bundle; the bind and repair sequence the Coding Workbench runs lives in
// `verified-task-workspace-binding.ts` and loads on demand (#4667).

import {
  getActiveTaskWorkspace,
  reconcileTaskWorkspaces,
  type ActiveWorkspaceView,
  type WorkbenchSlotScope,
} from "./task-workspace-api";
import { reportClientDiagnostic } from "./client-diagnostics";

export interface RestoreVerifiedActiveTaskWorkspaceOptions extends WorkbenchSlotScope {
  /**
   * The workspace identity whose restore verification the caller already holds for this session, or
   * `null`/absent when it holds none. Only an active view resolving to exactly this identity skips
   * the reconciliation pass; every other identity is verified again.
   */
  readonly verifiedWorkspaceId?: string | null;
}

/**
 * The restored view, and whether the caller may hold its verification. A workspace a live Coding run
 * holds (`run-owned`) is shown as the run's binding, but its verification is not held: once the run
 * ends, the next load verifies it again.
 */
export interface RestoredActiveTaskWorkspace {
  readonly view: ActiveWorkspaceView | null;
  readonly verified: boolean;
}

function restored(view: ActiveWorkspaceView | null, verified = true): RestoredActiveTaskWorkspace {
  return { view, verified: verified && view !== null };
}

function restoredWorkspaceStatus(
  entries: Awaited<ReturnType<typeof reconcileTaskWorkspaces>>["entries"],
  workspaceId: string,
): string {
  return entries.find((item) => item.workspaceId === workspaceId)?.status ?? "missing-report-entry";
}

/**
 * Restore-time counterpart of `bindVerifiedTaskWorkspace` in `verified-task-workspace-binding.ts`
 * (release-audit F-09b).
 *
 * A persisted active pointer can outlive the verified state the runtime launch authority requires
 * (`lastVerifiedHead`, managed-root identity): after a browser reload the server may still expose
 * a stale binding. Restoring surfaces therefore never claim a binding as-is — the active view is
 * re-verified through the SAME #447 reconciliation pass the bind sequence gates on (which also
 * re-stamps the verified head, so a merely-stale binding is repaired rather than just reported).
 *
 * Fail-closed contract: when the verification verdict is non-healthy but the re-read view still
 * claims healthy, this throws instead of returning — a restored binding must never claim more
 * readiness than the verification pass granted. A view whose own persisted health already shows
 * the problem is returned so drifted worktrees stay visible in the session context (#1990).
 *
 * The pass may be skipped for ONE workspace identity only: the caller passes the id whose
 * verification it already holds, and a re-read that still resolves to that same identity is
 * returned unverified. Anything else — a first read, a different active workspace, or a pointer
 * that moved — runs the full pass, because activating a binding is not verifying it
 * (`setActiveTaskWorkspace` does not reconcile). Scoping the skip to the identity, not to the
 * session, is what keeps repeated reloads of one workspace cheap without letting a later
 * activation claim a binding this pass never granted.
 */
export async function restoreVerifiedActiveTaskWorkspace(
  options: RestoreVerifiedActiveTaskWorkspaceOptions = {},
): Promise<RestoredActiveTaskWorkspace> {
  const slot = options.workbenchSlot;
  const active = await getActiveTaskWorkspace(slot);
  if (active === null) return restored(null);
  // Local bindings are re-proved by the server on every active read. The managed-worktree
  // reconciliation report intentionally has no entry for the selected checkout.
  if (active.instance.executionLocation === "local") return restored(active);
  if (active.instance.workspaceId === options.verifiedWorkspaceId) return restored(active);
  const report = await reconcileTaskWorkspaces({
    root: active.instance.repositoryRoot,
    workbenchSlot: slot,
  });
  // Re-read after the pass: reconciliation is the repair authority, so the settled view must be
  // the post-verification truth (fresh health, verified-head stamp, or a self-healed pointer).
  const reverified = await getActiveTaskWorkspace(slot);
  if (reverified === null) return restored(null);
  const status = restoredWorkspaceStatus(report.entries, reverified.instance.workspaceId);
  if (status === "healthy") return restored(reverified);
  // A view whose own health shows the problem stays visible, and a workspace a live run holds is
  // the run's binding (busy is its state, not a failed verification). Neither verification is held
  // past this load: the next load verifies again.
  if (reverified.instance.health !== "healthy" || status === "run-owned") {
    return restored(reverified, false);
  }
  // The verdict is a closed, content-free status (never an Error), so it is logged as itself: the
  // one fact an operator needs from this line is WHICH status refused the restored binding.
  reportClientDiagnostic(`[keiko] task workspace bind restore-verify failed: status=${status}`);
  throw new TaskWorkspaceRestoreVerificationError();
}

// Typed sentinel so UI surfaces can map the failure to the i18n API instead of rendering this
// developer-facing fallback text verbatim (the message is a non-localized safety net only).
export class TaskWorkspaceRestoreVerificationError extends Error {
  public constructor() {
    super("The active task workspace failed re-verification. Re-bind it before starting a run.");
    this.name = "TaskWorkspaceRestoreVerificationError";
  }
}
