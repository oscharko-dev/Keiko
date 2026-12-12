import type { WorkspaceInstance } from "@oscharko-dev/keiko-contracts";

export interface CodingRunBranchCheckout {
  readonly runId: string;
  readonly workspaceRoot: string;
}

export interface CodingRunAdmission {
  /** Claim a task before async admission. The caller releases it when the session is free. */
  readonly claim: (taskId: string, runId: string) => (() => void) | undefined;
  readonly owner: (taskId: string) => string | undefined;
  readonly reserveStartingWorkspace: (
    runId: string,
    workspace: WorkspaceInstance,
  ) => (() => void) | undefined;
  readonly usesStartingWorkspace: (holds: (workspace: WorkspaceInstance) => boolean) => boolean;
  readonly branchChangeInProgress: (workspaceRoot: string) => boolean;
  readonly branchChangeBlocked: (checkout: CodingRunBranchCheckout) => boolean;
  readonly reserveBranchChange: (checkout: CodingRunBranchCheckout) => (() => void) | undefined;
}

export type CodingCheckoutRelease = (() => void) & { readonly canonicalRoot?: string | undefined };
export type ReserveCodingCheckout = (workspaceRoot: string) => CodingCheckoutRelease | undefined;

/** Keeps the checkout reservation until the effect and its adoption or rollback have settled. */
export async function withReservedCodingCheckout<Result>(
  workspaceRoot: string,
  reserveCheckout: ReserveCodingCheckout | undefined,
  execute: (admitted: boolean, workspaceRoot: string) => Result | Promise<Result>,
): Promise<Result> {
  const release = reserveCheckout?.(workspaceRoot);
  try {
    return await execute(
      reserveCheckout === undefined || release !== undefined,
      release?.canonicalRoot ?? workspaceRoot,
    );
  } finally {
    release?.();
  }
}

function reserve<Value>(
  reservations: Map<string, Value>,
  key: string,
  value: Value,
): (() => void) | undefined {
  if (reservations.has(key)) return undefined;
  reservations.set(key, value);
  return (): void => {
    if (reservations.get(key) === value) reservations.delete(key);
  };
}

/** Admission ownership while a run prepares its durable snapshot. */
export function createCodingRunAdmission(): CodingRunAdmission {
  const tasks = new Map<string, { readonly runId: string }>();
  const workspaces = new Map<string, WorkspaceInstance>();
  const branchChanges = new Map<string, CodingRunBranchCheckout>();
  const branchChangeBlocked = ({ runId, workspaceRoot }: CodingRunBranchCheckout): boolean =>
    branchChanges.has(workspaceRoot) ||
    [...workspaces].some(
      ([pendingId, workspace]) =>
        pendingId !== runId && workspace.managedWorktreePath === workspaceRoot,
    );
  return {
    claim: (taskId, runId) => reserve(tasks, taskId, { runId }),
    owner: (taskId) => tasks.get(taskId)?.runId,
    reserveStartingWorkspace: (runId, workspace) =>
      branchChanges.has(workspace.managedWorktreePath)
        ? undefined
        : reserve(workspaces, runId, { ...workspace }),
    usesStartingWorkspace: (holds) => [...workspaces.values()].some(holds),
    branchChangeInProgress: (workspaceRoot) => branchChanges.has(workspaceRoot),
    branchChangeBlocked,
    reserveBranchChange: (checkout) =>
      branchChangeBlocked(checkout)
        ? undefined
        : reserve(branchChanges, checkout.workspaceRoot, { ...checkout }),
  };
}
