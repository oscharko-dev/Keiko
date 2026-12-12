import type { WorkspaceInstance } from "@oscharko-dev/keiko-contracts";

export interface CodingRunAdmission {
  /** Claim a task before async admission. The caller releases it when the session is free. */
  readonly claim: (taskId: string, runId: string) => (() => void) | undefined;
  readonly owner: (taskId: string) => string | undefined;
  readonly reserveStartingWorkspace: (
    runId: string,
    workspace: WorkspaceInstance,
  ) => (() => void) | undefined;
  readonly usesStartingWorkspace: (holds: (workspace: WorkspaceInstance) => boolean) => boolean;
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
  return {
    claim: (taskId, runId) => reserve(tasks, taskId, { runId }),
    owner: (taskId) => tasks.get(taskId)?.runId,
    reserveStartingWorkspace: (runId, workspace) => reserve(workspaces, runId, { ...workspace }),
    usesStartingWorkspace: (holds) => [...workspaces.values()].some(holds),
  };
}
