import type { WorkspaceInstance } from "@oscharko-dev/keiko-contracts";
import {
  claimWorkbenchCheckout,
  createWorkbenchStartingCheckouts,
  sameCheckout,
  workbenchCheckoutHeld,
} from "../workbench-checkout.js";

export interface CodingRunBranchCheckout {
  readonly runId: string;
  readonly workspaceRoot: string;
}

export interface CodingRunAdmission {
  /** Claim a task before async admission. The caller releases it when the session is free. */
  readonly claim: (taskId: string, runId: string) => (() => void) | undefined;
  /** One explicit Retry may prepare a successor for a recovered run across all Workbenches. */
  readonly claimRecoveryRetry: (predecessorRunId: string) => (() => void) | undefined;
  readonly owner: (taskId: string) => string | undefined;
  readonly reserveStartingWorkspace: (
    runId: string,
    workspace: WorkspaceInstance,
  ) => (() => void) | undefined;
  readonly startingWorkspaceOwner: (
    holds: (workspace: WorkspaceInstance) => boolean,
    exceptRunId?: string,
  ) => string | undefined;
  readonly branchChangeInProgress: (workspaceRoot: string) => boolean;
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
  const recoveryRetries = new Map<string, symbol>();
  const starting = createWorkbenchStartingCheckouts();
  const startingInCheckout = ({ runId, workspaceRoot }: CodingRunBranchCheckout): boolean =>
    starting.owner(
      (workspace) => sameCheckout(workspace.managedWorktreePath, workspaceRoot),
      runId,
    ) !== undefined;
  return {
    claim: (taskId, runId) => reserve(tasks, taskId, { runId }),
    claimRecoveryRetry: (predecessorRunId) => reserve(recoveryRetries, predecessorRunId, Symbol()),
    owner: (taskId) => tasks.get(taskId)?.runId,
    reserveStartingWorkspace: starting.reserve,
    startingWorkspaceOwner: starting.owner,
    branchChangeInProgress: workbenchCheckoutHeld,
    reserveBranchChange: (checkout): (() => void) | undefined => {
      const release = claimWorkbenchCheckout(
        checkout.workspaceRoot,
        () => startingInCheckout(checkout),
        checkout.runId,
      );
      return release === "refused" ? undefined : release;
    },
  };
}
