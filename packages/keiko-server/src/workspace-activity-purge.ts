// A Workbench's safe activity belongs to the workspace it was recorded in. Every write that moves the
// Workbench to another workspace ends it, but only once the server's workspace write guard
// (`workspace-write-guard.ts`) admitted the write: a refused switch keeps the activity it found.
import type { CodingSafeActivityProjection } from "./coding-runtime/codingSafeActivityProjection.js";
import type {
  WorkspaceLifecycleService,
  WorkspaceWrite,
  WorkspaceWriteAdmission,
} from "./task-workspace/types.js";

// A selection (Local checkout, folder) ends the previous workspace's safe activity like any switch.
function purgingSelection<Request, Result>(
  select: ((request: Request) => Result) | undefined,
  purge: () => void,
): ((request: Request) => Result) | undefined {
  return select === undefined
    ? undefined
    : (request): Result => {
        purge();
        return select(request);
      };
}

/**
 * A write ends the previous workspace's safe activity only once the server's write guard admitted
 * it, so a refused selection keeps the activity. An unguarded call (no `admit`) purges at once.
 */
export function purgingOnAdmission<
  Request extends { readonly admit?: WorkspaceWriteAdmission | undefined },
>(request: Request, purge: () => void): Request {
  const admit = request.admit;
  if (admit === undefined) {
    purge();
    return request;
  }
  return {
    ...request,
    admit: (write: WorkspaceWrite): void => {
      admit(write);
      purge();
    },
  };
}

export function activityAwareWorkspaceLifecycle(
  lifecycle: WorkspaceLifecycleService | undefined,
  projection: CodingSafeActivityProjection | undefined,
): WorkspaceLifecycleService | undefined {
  if (lifecycle === undefined || projection === undefined) return lifecycle;
  const purge = (): void => {
    projection.purgeAll("workspace-switch");
  };
  return {
    list: lifecycle.list,
    listAll: lifecycle.listAll,
    selectable: lifecycle.selectable,
    getActive: lifecycle.getActive,
    activeWorkspaceId: lifecycle.activeWorkspaceId,
    activeRepositoryRoot: lifecycle.activeRepositoryRoot,
    // The guarded lifecycle around this one checks a synchronous selection before calling it.
    selectLocal: purgingSelection(lifecycle.selectLocal, purge),
    selectFolder: purgingSelection(lifecycle.selectFolder, purge),
    setActive: (request): ReturnType<WorkspaceLifecycleService["setActive"]> =>
      lifecycle.setActive(purgingOnAdmission(request, purge)),
    clearActive: (options): void => {
      purge();
      lifecycle.clearActive(options);
    },
    pause: (request): ReturnType<WorkspaceLifecycleService["pause"]> =>
      lifecycle.pause(purgingOnAdmission(request, purge)),
    resume: (request): ReturnType<WorkspaceLifecycleService["resume"]> =>
      lifecycle.resume(purgingOnAdmission(request, purge)),
    prepareHandoff: (request): ReturnType<WorkspaceLifecycleService["prepareHandoff"]> =>
      lifecycle.prepareHandoff(purgingOnAdmission(request, purge)),
  };
}
