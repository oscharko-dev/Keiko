// Parallel Coding Workbenches (owner decision 2026-12-12) each own an active workspace pointer and
// may share one Local checkout. Every write that moves a Workbench's pointer, takes a workspace from
// under a run, or switches a shared checkout's branch passes ONE guard, in the same synchronous turn
// as the write itself:
//
// - every service that writes a workspace row or pointer (lifecycle, activation, provisioning,
//   repair, reconciliation) calls it before its FIRST write and again before every write that
//   follows an await (inside the pointer's or the workspace's critical section), so a refused
//   operation leaves the complete row as it was;
// - the server installs it on every Workbench's lifecycle, provisioning, repair and reconciliation
//   service it hands to routes and handlers (`installWorkspaceWriteGuards`), so no caller has to
//   remember to pass it. Cleanup needs none: it only accepts cleanup-eligible states (archived,
//   merged, abandoned, failed, cleanup-pending), and leaving `active` already passed this guard.
//
// The asynchronous half is the selection reservation (`admitWorkspaceSelection`): it ends a settled
// run's undo window and refuses every start of the selected Workbench until the write has settled.
import { isNativeWorkspaceWriteRunning } from "./coding-runtime/nativeWriteGate.js";
import { recordWriteGateBusy } from "./coding-runtime/opencodeRevert.js";
import {
  recordWorkspaceSelectionRefusal,
  type WorkspaceSelectionBlock,
} from "./coding-runtime/codingRuntimeOrchestrator.js";
import { processServerLogSink } from "./process-log-sink.js";
import type { UiHandlerDeps } from "./deps.js";
import { TaskWorkspaceError, WorkspaceRunHoldError } from "./task-workspace/errors.js";
import { readLocalCheckoutBinding } from "./task-workspace/local-checkout.js";
import type {
  LocalWorkspaceSelection,
  WorkspaceLifecycleService,
  WorkspaceProvisioningService,
  WorkspaceReconciliationService,
  WorkspaceRepairService,
  WorkspaceWrite,
  WorkspaceWriteAdmission,
} from "./task-workspace/types.js";
import {
  holdWorkbenchCheckout,
  logWorkbenchCheckoutRefused,
  workbenchCheckoutHeld,
  workbenchCheckoutOwned,
} from "./workbench-checkout.js";

type GuardView = Pick<
  UiHandlerDeps,
  | "activityLog"
  | "codingRuntimeOrchestrator"
  | "workbenchCheckoutInUse"
  | "workbenchWorkspaceHold"
  | "workbenchWorkspaceInUse"
  | "workspaceLifecycle"
  | "workspaceProvisioning"
  | "workspaceReconciliation"
  | "workspaceRepair"
>;

/** The guarded Workbench's own run keeps its pointer: a run there refuses the move. */
function refuseWhileSelectedWorkbenchRuns(
  deps: GuardView,
  correlationId: string | undefined,
): void {
  if (deps.codingRuntimeOrchestrator?.workspaceSelectionRefused(correlationId) === true) {
    throw new TaskWorkspaceError("RUN_ACTIVE", "A coding run is still active.");
  }
}

/**
 * A Local selection checks out its branch in the shared checkout, so it is refused while another
 * Workbench's run works there on another branch, or while a branch change holds the checkout.
 */
function refuseSharedCheckoutSwitch(
  deps: GuardView,
  write: LocalWorkspaceSelection,
  correlationId: string | undefined,
  exceptRunId?: string,
): void {
  const { root, branch } = write;
  const liveBranch = readLocalCheckoutBinding(root, correlationId)?.branch;
  if (
    deps.workbenchCheckoutInUse?.(root, exceptRunId, liveBranch === branch ? branch : undefined) ===
    true
  ) {
    throw new TaskWorkspaceError(
      "RUN_ACTIVE",
      "A coding run in another Workbench is still using this workspace.",
    );
  }
  if (isNativeWorkspaceWriteRunning(root)) {
    recordWriteGateBusy(undefined, correlationId);
    throw new TaskWorkspaceError(
      "BRANCH_CONFLICT",
      "A Coding run is still writing these files. Try again in a moment.",
    );
  }
  const release = write.checkoutRelease;
  if (
    release === undefined ? workbenchCheckoutHeld(root) : !workbenchCheckoutOwned(root, release)
  ) {
    throw checkoutSwitchInFlight(correlationId);
  }
}

function checkoutSwitchInFlight(correlationId: string | undefined): TaskWorkspaceError {
  logWorkbenchCheckoutRefused("git-mutation-in-flight", correlationId);
  return new TaskWorkspaceError(
    "LOCK_CONTENTION",
    "The Git Client is switching this checkout's branch. Try again once it has finished.",
  );
}

/** Prove and hold the Local target before the selecting lane can finalize its own staged Undo. */
export async function reserveLocalWorkspaceSelection(
  deps: GuardView,
  selection: LocalWorkspaceSelection,
  correlationId: string | undefined,
  workspaceId?: string,
): Promise<() => void> {
  // The only wait: every check below runs after it, so none can go stale before the hold.
  await deps.workspaceLifecycle?.prepareLocalSelection?.(selection.root);
  const block = deps.codingRuntimeOrchestrator?.workspaceSelectionBlock();
  const ownUndo =
    block?.cause === "runtime-slot-held" && block.undoWindowOpen === true ? block.runId : undefined;
  refuseSharedCheckoutSwitch(deps, selection, correlationId, ownUndo);
  deps.workspaceLifecycle?.verifyLocalSelection?.(selection, workspaceId);
  const release = holdWorkbenchCheckout(selection.root);
  if (release === undefined) throw checkoutSwitchInFlight(correlationId);
  return release;
}

function refuseWorkspaceTransition(
  deps: GuardView,
  { kind, workspaceId }: Extract<WorkspaceWrite, { readonly workspaceId: string }>,
  correlationId: string | undefined,
): void {
  const workspace = deps.workspaceProvisioning?.getInstance(workspaceId);
  if (deps.workbenchWorkspaceHold !== undefined) {
    const block = deps.workbenchWorkspaceHold(workspaceId, workspace?.managedWorktreePath, {
      ignoreUndoWindow: kind === "workspace-binding",
    });
    if (block !== undefined) throw loggedWorkspaceRunHold(deps, block, correlationId);
    return;
  }
  const byId = deps.workbenchWorkspaceInUse?.((instance) => instance.workspaceId === workspaceId);
  if (
    byId === true ||
    (workspace !== undefined &&
      deps.workbenchCheckoutInUse?.(workspace.managedWorktreePath) === true)
  )
    throw new WorkspaceRunHoldError("runtime-slot-held");
}

function loggedWorkspaceRunHold(
  deps: GuardView,
  block: WorkspaceSelectionBlock,
  correlationId: string | undefined,
): WorkspaceRunHoldError {
  recordWorkspaceSelectionRefusal(deps.activityLog ?? processServerLogSink(), block, correlationId);
  return new WorkspaceRunHoldError(
    block.undoWindowOpen === true || block.undoWindowClosing === true
      ? "retained-undo"
      : block.cause,
  );
}

/** The one guard of a Workbench's workspace writes; it throws to refuse the write. */
export function checkWorkspaceWrite(
  deps: GuardView,
  write: WorkspaceWrite,
  correlationId: string | undefined,
): void {
  if (write.kind === "workspace-transition" || write.kind === "workspace-binding") {
    refuseWorkspaceTransition(deps, write, correlationId);
    return;
  }
  refuseWhileSelectedWorkbenchRuns(deps, correlationId);
  if (write.kind === "local-checkout") refuseSharedCheckoutSwitch(deps, write, correlationId);
}

function admissionFor(
  view: () => GuardView,
  correlationId: string | undefined,
): WorkspaceWriteAdmission {
  return (write) => {
    checkWorkspaceWrite(view(), write, correlationId);
  };
}

const GUARDED = Symbol("workspace-write-guarded");

type Guarded<Service> = Service & { readonly [GUARDED]?: true };

/**
 * The lifecycle every route and handler of one Workbench receives. Each write passes the guard: an
 * asynchronous one (activation, resume, pause, handoff) inside the lifecycle right before its write,
 * a synchronous one (a Local or folder selection, clearing the pointer) right before the call, with
 * nothing awaited in between.
 */
export function guardedWorkspaceLifecycle(
  lifecycle: WorkspaceLifecycleService,
  view: () => GuardView,
): WorkspaceLifecycleService {
  if ((lifecycle as Guarded<WorkspaceLifecycleService>)[GUARDED] === true) return lifecycle;
  const { selectLocal, selectFolder } = lifecycle;
  const guarded: Guarded<WorkspaceLifecycleService> = {
    ...lifecycle,
    [GUARDED]: true,
    setActive: (request) =>
      lifecycle.setActive({ ...request, admit: admissionFor(view, request.correlationId) }),
    pause: (request) =>
      lifecycle.pause({ ...request, admit: admissionFor(view, request.correlationId) }),
    resume: (request) =>
      lifecycle.resume({ ...request, admit: admissionFor(view, request.correlationId) }),
    prepareHandoff: (request) =>
      lifecycle.prepareHandoff({ ...request, admit: admissionFor(view, request.correlationId) }),
    clearActive: (options) => {
      checkWorkspaceWrite(view(), { kind: "pointer" }, options?.correlationId);
      lifecycle.clearActive(options);
    },
    selectLocal:
      selectLocal === undefined
        ? undefined
        : (request): ReturnType<typeof selectLocal> => {
            const write = {
              kind: "local-checkout",
              root: request.root,
              branch: request.branch,
              checkoutRelease: request.checkoutRelease,
            } as const;
            checkWorkspaceWrite(view(), write, request.correlationId);
            return selectLocal(request);
          },
    selectFolder:
      selectFolder === undefined
        ? undefined
        : (request): ReturnType<typeof selectFolder> => {
            checkWorkspaceWrite(view(), { kind: "pointer" }, request.correlationId);
            return selectFolder(request);
          },
  };
  return guarded;
}

/** A repair takes a workspace from under no run: abandon and re-creation pass the same guard. */
export function guardedWorkspaceRepair(
  repair: WorkspaceRepairService,
  view: () => GuardView,
): WorkspaceRepairService {
  if ((repair as Guarded<WorkspaceRepairService>)[GUARDED] === true) return repair;
  const guarded: Guarded<WorkspaceRepairService> = {
    ...repair,
    [GUARDED]: true,
    repair: (request) =>
      repair.repair({ ...request, admit: admissionFor(view, request.correlationId) }),
  };
  return guarded;
}

/**
 * A provision request for a task whose workspace already exists reuses or re-flags that row: the
 * guard runs before that write, so a row a Workbench's run uses is never rewritten by it. A run's
 * own provisioning goes through the composition's unguarded service, never through this one.
 */
export function guardedWorkspaceProvisioning(
  provisioning: WorkspaceProvisioningService,
  view: () => GuardView,
): WorkspaceProvisioningService {
  if ((provisioning as Guarded<WorkspaceProvisioningService>)[GUARDED] === true) {
    return provisioning;
  }
  const guarded: Guarded<WorkspaceProvisioningService> = {
    ...provisioning,
    [GUARDED]: true,
    provision: (request) =>
      provisioning.provision({ ...request, admit: admissionFor(view, request.correlationId) }),
    activate: (request) => {
      const admit = admissionFor(view, request.correlationId);
      return provisioning.activate({
        ...request,
        admit: (): void => {
          admit({ kind: "workspace-binding", workspaceId: request.workspaceId });
        },
      });
    },
  };
  return guarded;
}

/**
 * A requested reconciliation pass stores a fresh classification per row: a row a Workbench's run
 * uses is carried forward unchanged instead of being rewritten under it.
 */
export function guardedWorkspaceReconciliation(
  reconciliation: WorkspaceReconciliationService,
  view: () => GuardView,
): WorkspaceReconciliationService {
  if ((reconciliation as Guarded<WorkspaceReconciliationService>)[GUARDED] === true) {
    return reconciliation;
  }
  const guarded: Guarded<WorkspaceReconciliationService> = {
    ...reconciliation,
    [GUARDED]: true,
    reconcile: (repositoryRoot, correlationId, parentCorrelationId) =>
      reconciliation.reconcile(
        repositoryRoot,
        correlationId,
        parentCorrelationId,
        admissionFor(view, correlationId),
      ),
  };
  return guarded;
}

/** Whether a workspace service carries the guard (a composition test reads it). */
export function isWorkspaceWriteGuarded(service: object | undefined): boolean {
  return service !== undefined && (service as Guarded<object>)[GUARDED] === true;
}

/** Installs the same write guard on each service exposed by this dependency view. */
export function installWorkspaceWriteGuards<Deps extends GuardView>(deps: Deps): Deps {
  const { workspaceLifecycle, workspaceRepair, workspaceProvisioning, workspaceReconciliation } =
    deps;
  const view = (): GuardView => deps;
  return Object.assign(deps, {
    ...(workspaceLifecycle === undefined
      ? {}
      : { workspaceLifecycle: guardedWorkspaceLifecycle(workspaceLifecycle, view) }),
    ...(workspaceRepair === undefined
      ? {}
      : { workspaceRepair: guardedWorkspaceRepair(workspaceRepair, view) }),
    ...(workspaceProvisioning === undefined
      ? {}
      : { workspaceProvisioning: guardedWorkspaceProvisioning(workspaceProvisioning, view) }),
    ...(workspaceReconciliation === undefined
      ? {}
      : { workspaceReconciliation: guardedWorkspaceReconciliation(workspaceReconciliation, view) }),
  });
}
