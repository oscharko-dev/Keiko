// A Workbench's safe activity belongs to the workspace binding it was recorded in. It ends only when
// that binding actually changes: after a successful write that moved the Workbench's active
// workspace (another workspace, another Local checkout or folder, or none). A refused or failed
// write, a pause or handoff of a workspace that is not the selected one, and a re-selection of the
// same binding keep the activity. This is a post-write effect, independent of the server's write
// guard (`workspace-write-guard.ts`).
import type { CodingSafeActivityProjection } from "./coding-runtime/codingSafeActivityProjection.js";
import type { WorkspaceLifecycleService } from "./task-workspace/types.js";

/** The Workbench's current binding: the active workspace and the root it binds. */
function bindingOf(lifecycle: WorkspaceLifecycleService): string {
  return `${lifecycle.activeWorkspaceId() ?? ""}\0${lifecycle.activeRepositoryRoot() ?? ""}`;
}

/** Runs a synchronous write and ends the activity when the binding changed. */
function purgingSync<Request, Result>(
  lifecycle: WorkspaceLifecycleService,
  write: ((request: Request) => Result) | undefined,
  purge: () => void,
): ((request: Request) => Result) | undefined {
  return write === undefined
    ? undefined
    : (request): Result => {
        const before = bindingOf(lifecycle);
        const result = write(request);
        if (bindingOf(lifecycle) !== before) purge();
        return result;
      };
}

/** Runs an asynchronous write and ends the activity once it settled with a changed binding. */
function purgingAsync<Request, Result>(
  lifecycle: WorkspaceLifecycleService,
  write: (request: Request) => Promise<Result>,
  purge: () => void,
): (request: Request) => Promise<Result> {
  return async (request): Promise<Result> => {
    const before = bindingOf(lifecycle);
    const result = await write(request);
    if (bindingOf(lifecycle) !== before) purge();
    return result;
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
    selectLocal: purgingSync(lifecycle, lifecycle.selectLocal, purge),
    selectFolder: purgingSync(lifecycle, lifecycle.selectFolder, purge),
    setActive: purgingAsync(lifecycle, lifecycle.setActive, purge),
    clearActive: (options): void => {
      purgingSync(lifecycle, lifecycle.clearActive, purge)?.(options);
    },
    pause: purgingAsync(lifecycle, lifecycle.pause, purge),
    resume: purgingAsync(lifecycle, lifecycle.resume, purge),
    prepareHandoff: purgingAsync(lifecycle, lifecycle.prepareHandoff, purge),
  };
}
