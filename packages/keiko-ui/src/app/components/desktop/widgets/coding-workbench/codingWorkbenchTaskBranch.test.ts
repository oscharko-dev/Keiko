import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  CodingHistoryDetail,
  CodingHistoryTask,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import { LOCAL_CHECKOUT_WORKSPACE_ID_PREFIX } from "@oscharko-dev/keiko-contracts/runtime/task-workspace";
import { movedTaskBranch, useLocalTaskBranchChoice } from "./codingWorkbenchTaskBranch";

const ROOT = "/repos/keiko";

function detail(overrides: Partial<CodingHistoryTask> = {}): CodingHistoryDetail {
  return {
    task: {
      id: "task-1",
      title: "Fix the sum",
      projectPath: ROOT,
      modelId: "model-a",
      branch: "fix/sum",
      workspaceId: `${LOCAL_CHECKOUT_WORKSPACE_ID_PREFIX}${ROOT}`,
      taskId: "task-1",
      status: "active",
      createdAt: 1,
      updatedAt: 2,
      ...overrides,
    },
    messages: [],
    truncated: false,
  };
}

const moved = {
  repositoryRoot: ROOT,
  checkoutBranch: "main",
  selectedBranch: undefined,
  runIsActive: false,
} as const;

describe("movedTaskBranch", () => {
  it("names both branches when the checkout of an open local task moved to another branch", () => {
    expect(movedTaskBranch(detail(), moved)).toEqual({ taskBranch: "fix/sum", nextBranch: "main" });
  });

  it("prefers the chosen branch over the checkout's branch", () => {
    expect(movedTaskBranch(detail(), { ...moved, selectedBranch: "release" })).toEqual({
      taskBranch: "fix/sum",
      nextBranch: "release",
    });
  });

  it("clears once the task's own branch is chosen again", () => {
    expect(movedTaskBranch(detail(), { ...moved, selectedBranch: "fix/sum" })).toBeNull();
  });

  it("stays clear while the checkout is on the task's branch", () => {
    expect(movedTaskBranch(detail(), { ...moved, checkoutBranch: "fix/sum" })).toBeNull();
  });

  it("stays clear while the checkout's branch is unknown and none is chosen", () => {
    expect(movedTaskBranch(detail(), { ...moved, checkoutBranch: null })).toBeNull();
  });

  it("stays clear without a task, during a run, and for another repository", () => {
    expect(movedTaskBranch(null, moved)).toBeNull();
    expect(movedTaskBranch(detail(), { ...moved, runIsActive: true })).toBeNull();
    expect(movedTaskBranch(detail(), { ...moved, repositoryRoot: "/repos/other" })).toBeNull();
    expect(movedTaskBranch(detail(), { ...moved, repositoryRoot: null })).toBeNull();
  });

  it("asks before the next message can reopen a completed task on a different branch", () => {
    const completed = detail({ status: "completed" });
    expect(movedTaskBranch(completed, moved)).toEqual({
      taskBranch: "fix/sum",
      nextBranch: "main",
    });
    expect(movedTaskBranch(completed, { ...moved, checkoutBranch: "fix/sum" })).toBeNull();
    const detached = { ...moved, noCurrentBranch: true, checkoutBranch: null };
    expect(movedTaskBranch(completed, detached)).toEqual({
      taskBranch: "fix/sum",
      nextBranch: null,
    });
    expect(movedTaskBranch(completed, { ...moved, runIsActive: true })).toBeNull();
  });

  it("stays clear for imported and isolated tasks", () => {
    expect(movedTaskBranch(detail({ origin: "imported" }), moved)).toBeNull();
    expect(movedTaskBranch(detail({ workspaceId: "ws-isolated-1" }), moved)).toBeNull();
  });
});

describe("useLocalTaskBranchChoice", () => {
  it("does not carry an unacknowledged pick from one task to the next", () => {
    const onSelect = vi.fn();
    const { result, rerender } = renderHook(
      (id: string) =>
        useLocalTaskBranchChoice(detail({ id, taskId: id }).task, ROOT, "release", null, onSelect),
      { initialProps: "task-1" },
    );
    act(() => result.current.select("release", ROOT));
    rerender("task-1");
    expect(result.current.branch).toBe("release");
    rerender("task-2");
    expect(result.current.branch).toBeUndefined();
  });
});
