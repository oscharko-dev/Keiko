import { useCallback, useEffect, useRef } from "react";
import type { CodingHistoryDetail } from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  LOCAL_CHECKOUT_WORKSPACE_ID_PREFIX,
  type WorkspaceInstance,
} from "@oscharko-dev/keiko-contracts/runtime/task-workspace";
import type { RepositoryBranchState } from "../../hooks/useRepositoryBranchState";

/** The branch an open local task belongs to, and the branch its next message would run on. */
export interface TaskBranchMove {
  readonly taskBranch: string;
  readonly nextBranch: string | null;
}

export function localCheckoutTask(
  detail: CodingHistoryDetail | null,
): CodingHistoryDetail["task"] | undefined {
  const task = detail?.task;
  return task?.workspaceId.startsWith(LOCAL_CHECKOUT_WORKSPACE_ID_PREFIX) === true &&
    task.origin !== "imported"
    ? task
    : undefined;
}

type SelectBranch = (branch: string, root: string | null) => void;
interface BranchPick {
  readonly branch: string;
  readonly root: string | null;
  readonly taskId: string | undefined;
}

/** Whether the saved branch is the pick made while this very task was open. */
function answersPick(
  pick: BranchPick | undefined,
  taskId: string | undefined,
  root: string | undefined,
  saved: string | undefined,
): boolean {
  return (
    pick !== undefined && pick.taskId === taskId && pick.root === root && pick.branch === saved
  );
}

/** A restored picker value cannot override a task's current Local checkout. A new pick can. */
export function useLocalTaskBranchChoice(
  task: ReturnType<typeof localCheckoutTask>,
  root: string | undefined,
  saved: string | undefined,
  instance: WorkspaceInstance | null,
  onSelect: SelectBranch,
): {
  readonly root: string | undefined;
  readonly branch: string | undefined;
  readonly select: SelectBranch;
} {
  const picked = useRef<BranchPick | undefined>(undefined);
  const taskId = task?.id;
  const select = useCallback<SelectBranch>(
    (branch, root) => {
      picked.current = { branch, root, taskId };
      onSelect(branch, root);
    },
    [onSelect, taskId],
  );
  const liveBranch = instance?.taskBranch;
  useEffect(() => {
    if (picked.current?.root === instance?.repositoryRoot && picked.current?.branch === liveBranch)
      picked.current = undefined;
  }, [instance?.repositoryRoot, liveBranch]);
  const asked = answersPick(picked.current, taskId, task?.projectPath, saved);
  return {
    root: root ?? task?.projectPath,
    branch: task === undefined || asked ? saved : undefined,
    select,
  };
}

/** The branch inventory already listens for Git window writes. Read their checked binding too. */
export function useLocalCheckoutBranchRefresh(
  local: boolean,
  inventory: Pick<RepositoryBranchState, "root" | "loading" | "currentBranch">,
  refresh: () => Promise<boolean>,
): void {
  const seen = useRef<{ readonly root: string; readonly branch: string | null } | undefined>(
    undefined,
  );
  const { root, loading, currentBranch } = inventory;
  useEffect(() => {
    if (!local || root === null || loading) return;
    const previous = seen.current;
    seen.current = { root, branch: currentBranch };
    if (previous?.root === root && previous.branch !== currentBranch) void refresh();
  }, [local, root, loading, currentBranch, refresh]);
}

export function localTaskMoveState({
  detail,
  repositoryRoot,
  inventory,
  selectedBranch,
  activeInstance,
  runIsActive,
  historyHeld,
}: {
  readonly detail: CodingHistoryDetail | null;
  readonly repositoryRoot: string | null;
  readonly inventory: Pick<RepositoryBranchState, "response" | "currentBranch">;
  readonly selectedBranch: string | undefined;
  readonly activeInstance: WorkspaceInstance | null;
  readonly runIsActive: boolean;
  readonly historyHeld: boolean;
}): { readonly move: TaskBranchMove | null; readonly holdsBinding: boolean } {
  const task = localCheckoutTask(detail);
  const move = movedTaskBranch(detail, {
    repositoryRoot,
    checkoutBranch: inventory.currentBranch,
    selectedBranch: selectedBranch === task?.branch ? selectedBranch : undefined,
    runIsActive,
    noCurrentBranch: inventory.response?.available === true && !inventory.response.truncated,
  });
  return {
    move,
    holdsBinding:
      historyHeld ||
      (task !== undefined && (activeInstance?.workspaceId !== task.workspaceId || move !== null)),
  };
}

/**
 * A Local task admits its next message on its saved branch. When the checkout moved, name both
 * branches so the person can explicitly confirm the current one or return to the saved one.
 * An imported task has its own continuation flow. An explicitly opened completed task can keep
 * its branch or confirm a different one before its next message reopens it.
 */
export function movedTaskBranch(
  detail: CodingHistoryDetail | null,
  input: {
    readonly repositoryRoot: string | null;
    readonly checkoutBranch: string | null;
    readonly selectedBranch: string | undefined;
    readonly runIsActive: boolean;
    readonly noCurrentBranch?: boolean;
  },
): TaskBranchMove | null {
  const task = localCheckoutTask(detail);
  if (task === undefined || input.runIsActive) return null;
  if (task.projectPath !== input.repositoryRoot) return null;
  const nextBranch = input.selectedBranch ?? input.checkoutBranch;
  if (nextBranch === task.branch || (nextBranch === null && input.noCurrentBranch !== true))
    return null;
  return { taskBranch: task.branch, nextBranch };
}
