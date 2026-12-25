/**
 * Hook tests for useCodingWorkbenchRunWorkspace.
 *
 * Regression context (#3381 review): run attribution used to be read from the shell's live
 * workspace pointer. The server binds a run to the pointer it reads synchronously when Start
 * arrives and then awaits runtime startup, so the response's `runId` can land after the operator
 * moved that pointer — at which point every surface that describes the run (composer chips, context
 * bar, Git target, editor-bridge root) named the wrong workspace while the run's authority stayed
 * with the workspace it started in. These tests pin the submission-time capture, the lock that
 * holds it for the run's lifetime, and the mismatch signal that is the ONLY thing the live pointer
 * is allowed to decide.
 */
import { act, renderHook, type RenderHookResult } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { CodingWorkbenchWorkspaceProjection } from "@/lib/coding-workbench-live-state";
import {
  useCodingWorkbenchRunWorkspace,
  type CodingWorkbenchRunWorkspace,
  type CodingWorkbenchRunWorkspaceBinding,
} from "./useCodingWorkbenchRunWorkspace";

function projection(workspaceId: string, taskBranch: string): CodingWorkbenchWorkspaceProjection {
  return {
    workspaceId,
    taskId: `task-${workspaceId}`,
    taskBranch,
    health: "healthy",
    switching: false,
  };
}

const WORKSPACE_A: CodingWorkbenchRunWorkspace = {
  root: "/worktrees/a",
  workspaceId: "workspace-a",
  baseBranch: "dev",
  taskBranch: "issue/a",
  workspace: projection("workspace-a", "issue/a"),
  trust: {
    repositoryRoot: "/repos/a",
    worktreeRoot: "/worktrees/a",
    repositoryId: "repository-a",
    workspaceId: "workspace-a",
    correlationId: "correlation-workspace-a",
  },
};

const WORKSPACE_B: CodingWorkbenchRunWorkspace = {
  root: "/worktrees/b",
  workspaceId: "workspace-b",
  baseBranch: "main",
  taskBranch: "issue/b",
  workspace: projection("workspace-b", "issue/b"),
  trust: {
    repositoryRoot: "/repos/b",
    worktreeRoot: "/worktrees/b",
    repositoryId: "repository-b",
    workspaceId: "workspace-b",
    correlationId: "correlation-workspace-b",
  },
};

const UNBOUND: CodingWorkbenchRunWorkspace = {
  root: null,
  workspaceId: null,
  baseBranch: null,
  taskBranch: null,
  workspace: null,
  trust: null,
};

const SERVER_BINDING: Readonly<Record<string, string>> = {
  "run-1": "workspace-a",
  "run-2": "workspace-b",
};

interface Props {
  readonly runId: string | undefined;
  /** The workspace the server bound the run to; by default run-1 to A and run-2 to B. */
  readonly runWorkspaceId?: string | undefined;
  readonly live: CodingWorkbenchRunWorkspace;
  readonly bindingPending: boolean;
}

function renderRunWorkspace(
  initialProps: Props,
): RenderHookResult<CodingWorkbenchRunWorkspaceBinding, Props> {
  return renderHook(
    (props: Props) =>
      useCodingWorkbenchRunWorkspace({
        ...props,
        runWorkspaceId:
          "runWorkspaceId" in props
            ? props.runWorkspaceId
            : props.runId === undefined
              ? undefined
              : SERVER_BINDING[props.runId],
      }),
    { initialProps },
  );
}

describe("useCodingWorkbenchRunWorkspace", () => {
  it("attributes a delayed Start to the workspace it was submitted against", () => {
    const { result, rerender } = renderRunWorkspace({
      runId: undefined,
      live: WORKSPACE_A,
      bindingPending: false,
    });
    act(() => {
      result.current.captureSubmission();
    });

    // The operator moves the singleton pointer while the Start request is still in flight, and the
    // binding is transiently unreadable during the switch.
    rerender({ runId: undefined, live: UNBOUND, bindingPending: true });
    rerender({ runId: undefined, live: WORKSPACE_B, bindingPending: false });
    // The delayed Start response finally lands.
    rerender({ runId: "run-1", live: WORKSPACE_B, bindingPending: false });

    expect(result.current.bound).toStrictEqual(WORKSPACE_A);
    expect(result.current.mismatched).toBe(true);
  });

  it("holds the run's workspace across a mid-run switch and reports the mismatch", () => {
    const { result, rerender } = renderRunWorkspace({
      runId: undefined,
      live: WORKSPACE_A,
      bindingPending: false,
    });
    act(() => {
      result.current.captureSubmission();
    });
    rerender({ runId: "run-1", live: WORKSPACE_A, bindingPending: false });
    expect(result.current.bound).toStrictEqual(WORKSPACE_A);
    expect(result.current.mismatched).toBe(false);

    rerender({ runId: "run-1", live: WORKSPACE_B, bindingPending: false });
    expect(result.current.bound).toStrictEqual(WORKSPACE_A);
    expect(result.current.mismatched).toBe(true);

    // Switching back re-aligns the pointer with the run; the attribution never moved.
    rerender({ runId: "run-1", live: WORKSPACE_A, bindingPending: false });
    expect(result.current.bound).toStrictEqual(WORKSPACE_A);
    expect(result.current.mismatched).toBe(false);
  });

  it("never claims a mismatch while the live binding is unsettled", () => {
    const { result, rerender } = renderRunWorkspace({
      runId: "run-1",
      live: WORKSPACE_A,
      bindingPending: false,
    });
    rerender({ runId: "run-1", live: UNBOUND, bindingPending: true });

    expect(result.current.bound).toStrictEqual(WORKSPACE_A);
    expect(result.current.mismatched).toBe(false);
  });

  it("adopts the live workspace for a run it did not submit, once the binding settles", () => {
    const { result, rerender } = renderRunWorkspace({
      runId: "run-1",
      live: UNBOUND,
      bindingPending: true,
    });
    expect(result.current.bound).toStrictEqual(UNBOUND);

    rerender({ runId: "run-1", live: WORKSPACE_A, bindingPending: false });
    expect(result.current.bound).toStrictEqual(WORKSPACE_A);
  });

  it("re-arms for a new run and forgets the previous run's workspace", () => {
    const { result, rerender } = renderRunWorkspace({
      runId: undefined,
      live: WORKSPACE_A,
      bindingPending: false,
    });
    act(() => {
      result.current.captureSubmission();
    });
    rerender({ runId: "run-1", live: WORKSPACE_A, bindingPending: false });

    // A second run submitted from workspace B: the capture belongs to it, not to run-1.
    rerender({ runId: "run-1", live: WORKSPACE_B, bindingPending: false });
    act(() => {
      result.current.captureSubmission();
    });
    rerender({ runId: "run-2", live: WORKSPACE_B, bindingPending: false });

    expect(result.current.bound).toStrictEqual(WORKSPACE_B);
    expect(result.current.mismatched).toBe(false);
  });

  it("reports no attribution at all while no run is bound", () => {
    const { result } = renderRunWorkspace({
      runId: undefined,
      live: WORKSPACE_A,
      bindingPending: false,
    });

    expect(result.current.bound).toBeNull();
    expect(result.current.mismatched).toBe(false);
  });

  // #4698: a root is frozen for a run only from a binding the server bound that run to.
  it("never adopts another task's live workspace for a run it did not submit", () => {
    const { result, rerender } = renderRunWorkspace({
      runId: "run-1",
      live: WORKSPACE_B,
      bindingPending: false,
    });
    expect(result.current.bound).toStrictEqual(UNBOUND);
    expect(result.current.mismatched).toBe(false);

    // Once the pointer names the run's own workspace, the run adopts it.
    rerender({ runId: "run-1", live: WORKSPACE_A, bindingPending: false });
    expect(result.current.bound).toStrictEqual(WORKSPACE_A);
  });

  it("keeps a rootless run unbound while the live binding names another workspace", () => {
    const { result, rerender } = renderRunWorkspace({
      runId: "run-1",
      live: UNBOUND,
      bindingPending: true,
    });
    rerender({ runId: "run-1", live: WORKSPACE_B, bindingPending: false });
    expect(result.current.bound).toStrictEqual(UNBOUND);
    rerender({ runId: "run-1", live: WORKSPACE_A, bindingPending: false });
    expect(result.current.bound).toStrictEqual(WORKSPACE_A);
  });

  it("refuses a submission capture the server did not bind the run to", () => {
    const { result, rerender } = renderRunWorkspace({
      runId: undefined,
      live: WORKSPACE_B,
      bindingPending: false,
    });
    act(() => {
      result.current.captureSubmission();
    });
    rerender({ runId: "run-1", live: WORKSPACE_B, bindingPending: false });
    expect(result.current.bound).toStrictEqual(UNBOUND);
  });

  it("binds nothing for a run whose snapshot names no workspace", () => {
    const { result } = renderRunWorkspace({
      runId: "run-1",
      runWorkspaceId: undefined,
      live: WORKSPACE_A,
      bindingPending: false,
    });
    expect(result.current.bound).toStrictEqual(UNBOUND);
  });

  // A reopened window reads the workspace pointer and the runtime's projection separately. Where the
  // projection came second, a run paused for the trust decision never offered it (board #82).
  it("takes the projection and trust target that resolve after the root, in a reopened window", () => {
    const early = { ...WORKSPACE_A, workspace: null, trust: null };
    const { result, rerender } = renderRunWorkspace({
      runId: "run-1",
      live: early,
      bindingPending: false,
    });
    expect(result.current.bound).toStrictEqual(early);

    rerender({ runId: "run-1", live: WORKSPACE_A, bindingPending: false });

    expect(result.current.bound).toStrictEqual(WORKSPACE_A);
  });

  it("never takes another checkout's facts for the bound run", () => {
    const early = { ...WORKSPACE_A, workspace: null, trust: null };
    const { result, rerender } = renderRunWorkspace({
      runId: "run-1",
      live: early,
      bindingPending: false,
    });
    rerender({ runId: "run-1", live: WORKSPACE_B, bindingPending: false });
    rerender({
      runId: "run-1",
      live: { ...WORKSPACE_A, root: "/worktrees/other" },
      bindingPending: false,
    });
    rerender({ runId: "run-1", live: WORKSPACE_A, bindingPending: true });

    expect(result.current.bound).toStrictEqual(early);
  });
});
