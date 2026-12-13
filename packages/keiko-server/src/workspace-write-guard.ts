// Parallel Coding Workbenches (owner decision 2026-12-12) each own an active workspace pointer and
// may share one Local checkout. Every write that moves a Workbench's pointer, takes a workspace from
// under a run, or switches a shared checkout's branch passes ONE guard, in the same synchronous turn
// as the write itself:
//
// - the lifecycle calls it right before its write, after its last await (inside the pointer's or
//   the workspace's critical section);
// - the server installs it on every Workbench's lifecycle and repair service it hands to routes and
//   handlers (`installWorkspaceWriteGuards`), so no caller has to remember to pass it.
//
// The asynchronous half is the selection reservation (`admitWorkspaceSelection`): it ends a settled
// run's undo window and refuses every start of the selected Workbench until the write has settled.
import type { WorkspaceInstance } from "@oscharko-dev/keiko-contracts";
import type { UiHandlerDeps } from "./deps.js";
import { TaskWorkspaceError } from "./task-workspace/errors.js";
import type {
  WorkspaceLifecycleService,
  WorkspaceRepairService,
  WorkspaceWrite,
  WorkspaceWriteAdmission,
} from "./task-workspace/types.js";
import {
  logWorkbenchCheckoutRefused,
  runUsesWorkspace,
  sameCheckout,
  workbenchCheckoutHeld,
} from "./workbench-checkout.js";

type GuardView = Pick<
  UiHandlerDeps,
  | "codingRuntimeOrchestrator"
  | "workbenchSlotRoster"
  | "workspaceLifecycle"
  | "workspaceProvisioning"
  | "workspaceRepair"
>;

/**
 * Whether a Workbench's run uses a workspace the predicate names: it executes, awaits its recovery,
 * is starting, or keeps its undo window. `includeSelected` counts the guarded Workbench's own run.
 */
function workbenchRunsIn(
  deps: GuardView,
  holds: (instance: WorkspaceInstance) => boolean,
  includeSelected: boolean,
): boolean {
  const roster = deps.workbenchSlotRoster?.() ?? [deps as UiHandlerDeps];
  return roster.some((view) => {
    const orchestrator = view.codingRuntimeOrchestrator;
    if (orchestrator === undefined) return false;
    if (!includeSelected && orchestrator === deps.codingRuntimeOrchestrator) return false;
    const workspaceId = view.workspaceLifecycle?.activeWorkspaceId();
    if (workspaceId === undefined) return false;
    const instance = view.workspaceProvisioning?.getInstance(workspaceId);
    if (instance === undefined || !holds(instance)) return false;
    return runUsesWorkspace(orchestrator.workspaceSelectionBlock());
  });
}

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
  write: Extract<WorkspaceWrite, { readonly kind: "local-checkout" }>,
  correlationId: string | undefined,
): void {
  const { root, branch } = write;
  const holds = (instance: WorkspaceInstance): boolean =>
    instance.executionLocation === "local" &&
    sameCheckout(instance.repositoryRoot, root) &&
    instance.taskBranch !== branch;
  if (workbenchRunsIn(deps, holds, false)) {
    throw new TaskWorkspaceError(
      "RUN_ACTIVE",
      "A coding run in another Workbench is still using this workspace.",
    );
  }
  if (!workbenchCheckoutHeld(root)) return;
  logWorkbenchCheckoutRefused("git-mutation-in-flight", correlationId);
  throw new TaskWorkspaceError(
    "LOCK_CONTENTION",
    "The Git Client is switching this checkout's branch. Try again once it has finished.",
  );
}

/** The one guard of a Workbench's workspace writes; it throws to refuse the write. */
export function checkWorkspaceWrite(
  deps: GuardView,
  write: WorkspaceWrite,
  correlationId: string | undefined,
): void {
  if (write.kind === "workspace-transition") {
    const named = (instance: WorkspaceInstance): boolean =>
      instance.workspaceId === write.workspaceId;
    if (workbenchRunsIn(deps, named, true)) {
      throw new TaskWorkspaceError("RUN_ACTIVE", "A coding run is still using this workspace.");
    }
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
            const write = { kind: "local-checkout", root: request.root, branch: request.branch };
            checkWorkspaceWrite(view(), write as WorkspaceWrite, request.correlationId);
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

/** Whether a lifecycle or repair service carries the guard (a composition test reads it). */
export function isWorkspaceWriteGuarded(service: object | undefined): boolean {
  return service !== undefined && (service as Guarded<object>)[GUARDED] === true;
}

/**
 * Installs the guard on the server's own lifecycle and repair service and on every further
 * Workbench's view. Each guard reads its own view when a write runs, so the roster and runs it sees
 * are the current ones.
 */
export function installWorkspaceWriteGuards<Deps extends GuardView>(deps: Deps): Deps {
  const views = [
    deps,
    ...((deps as Partial<UiHandlerDeps>).workbenchSlotDeps?.values() ?? []),
  ] as GuardView[];
  for (const view of views) installOn(view);
  return deps;
}

function installOn(view: GuardView): void {
  const lifecycle = view.workspaceLifecycle;
  const repair = view.workspaceRepair;
  Object.assign(view, {
    ...(lifecycle === undefined
      ? {}
      : { workspaceLifecycle: guardedWorkspaceLifecycle(lifecycle, () => view) }),
    ...(repair === undefined
      ? {}
      : { workspaceRepair: guardedWorkspaceRepair(repair, () => view) }),
  });
}
