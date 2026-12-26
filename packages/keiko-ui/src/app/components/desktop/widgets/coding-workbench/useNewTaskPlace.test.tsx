// N153: a new task made its worktree, the bind of it was refused, and the next run started in the
// previous task's worktree and read its changes. Driven through the real workspace state and task
// session; only the server's answers are replaced.
import { act, renderHook, waitFor, type RenderHookResult } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  WorkspaceInstance,
  WorkspaceReconciliationReport,
  WorkspaceReconciliationStatus,
} from "@oscharko-dev/keiko-contracts";
import * as api from "@/lib/task-workspace-api";
import { ApiError } from "@/lib/api-shared-primitives";
import type { ActiveWorkspaceApi } from "../../context/ActiveWorkspaceContext";
import { useActiveWorkspaceState } from "../../hooks/useActiveWorkspaceState";
import { useCodingTaskSession, type CodingTaskSession } from "./useCodingTaskSession";

const AT = "2026-12-26T19:19:41.000Z";

function instance(workspaceId: string): WorkspaceInstance {
  return {
    schemaVersion: "1",
    workspaceId,
    taskId: `task-${workspaceId}`,
    repositoryId: "repo-one",
    repositoryRoot: "/repo",
    baseBranch: "main",
    taskBranch: `keiko/task/${workspaceId}`,
    managedWorktreePath: `/worktrees/${workspaceId}`,
    gitdirIdentity: `gitdir-${workspaceId}`,
    lifecycleState: "active",
    health: "healthy",
    lock: null,
    createdAt: AT,
    updatedAt: AT,
    driftMarkers: [],
    recoveryHints: [],
    auditCorrelationId: `correlation-${workspaceId}`,
  };
}

function view(workspaceId: string): api.ActiveWorkspaceView {
  const bound = instance(workspaceId);
  return {
    instance: bound,
    binding: {
      schemaVersion: "1",
      workspaceId,
      taskId: bound.taskId,
      activeRoot: bound.managedWorktreePath,
      boundSurfaces: ["git-delivery"],
      gitDeliveryRoot: bound.managedWorktreePath,
      editorProjectRoot: bound.managedWorktreePath,
    },
    pointer: { workspaceId, setBy: "studio-operator", setAt: AT, updatedAt: AT },
  };
}

// What the server holds: the pointer, and what the next pass and activation answer.
const server = {
  active: "ws-a",
  next: "healthy" as WorkspaceReconciliationStatus,
  refusal: undefined as ApiError | undefined,
};

beforeEach(() => {
  Object.assign(server, { active: "ws-a", next: "healthy", refusal: undefined });
  vi.spyOn(api, "getActiveTaskWorkspace").mockImplementation(async () => view(server.active));
  vi.spyOn(api, "listTaskWorkspaces").mockResolvedValue([instance("ws-a")]);
  vi.spyOn(api, "provisionTaskWorkspace").mockImplementation(async () => ({
    instance: instance("ws-b"),
    binding: view("ws-b").binding,
    created: true,
  }));
  vi.spyOn(api, "reconcileTaskWorkspaces").mockImplementation(
    async (): Promise<WorkspaceReconciliationReport> => ({
      schemaVersion: "1",
      generatedAt: AT,
      entries: ["ws-a", "ws-b", "ws-c"].map((workspaceId) => ({
        schemaVersion: "1" as const,
        workspaceId,
        taskId: `task-${workspaceId}`,
        lifecycleState: "active" as const,
        health: "healthy" as const,
        status: workspaceId === "ws-b" ? server.next : "healthy",
        driftMarkers: [],
        recoveryHints: [],
        repairable: false,
        operatorActionRequired: false,
      })),
      activeRestoration: { kind: "restored", workspaceId: server.active },
    }),
  );
  vi.spyOn(api, "setActiveTaskWorkspace").mockImplementation(async ({ workspaceId }) => {
    if (server.refusal !== undefined) throw server.refusal;
    server.active = workspaceId;
    return view(workspaceId);
  });
});

afterEach(() => vi.restoreAllMocks());

function renderSession(): RenderHookResult<
  {
    readonly workspace: ActiveWorkspaceApi;
    readonly session: CodingTaskSession;
  },
  unknown
> {
  return renderHook(() => {
    const workspace = useActiveWorkspaceState();
    const session = useCodingTaskSession({
      snapshot: null,
      active: false,
      workspace,
      root: "/repo",
      location: "worktree",
      selection: undefined,
    });
    return { workspace, session };
  });
}

async function ready(hook: ReturnType<typeof renderSession>): Promise<void> {
  await act(() => hook.result.current.workspace.refresh());
}

const REFUSALS = [
  ["the pass reports the new worktree locked", { next: "locked" as const }],
  [
    "the activation is refused while a run is active",
    { refusal: new ApiError("RUN_ACTIVE", "A coding run is still active.", 409) },
  ],
] as const;

describe("a new task whose worktree is not bound (N153)", () => {
  it.each(REFUSALS)("starts nothing until the person answers: %s", async (_case, answer) => {
    const hook = renderSession();
    await ready(hook);
    Object.assign(server, answer);

    await act(() => hook.result.current.session.newTask());

    expect(hook.result.current.workspace.activeInstance?.workspaceId).toBe("ws-a");
    expect(hook.result.current.session.newPlace).toBeDefined();
    // One notice for one failure: the generic task sentence stays away.
    expect(hook.result.current.session.error).toBe(false);

    Object.assign(server, { next: "healthy", refusal: undefined });
    await act(async () => hook.result.current.session.newPlace?.retry());

    await waitFor(() => expect(hook.result.current.session.newPlace).toBeUndefined());
    expect(hook.result.current.workspace.activeInstance?.workspaceId).toBe("ws-b");
    // The retry completes the worktree already made instead of leaving it behind for another one.
    const calls = vi.mocked(api.provisionTaskWorkspace).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1]?.[0].taskId).toBe(calls[0]?.[0].taskId);
  });

  it("frees the start once the person keeps the previous worktree", async () => {
    const hook = renderSession();
    await ready(hook);
    server.next = "locked";
    await act(() => hook.result.current.session.newTask());

    act(() => hook.result.current.session.newPlace?.keepPrevious());

    expect(hook.result.current.session.newPlace).toBeUndefined();
    expect(hook.result.current.workspace.activeInstance?.workspaceId).toBe("ws-a");
  });

  it("asks again when the retry is refused too", async () => {
    const hook = renderSession();
    await ready(hook);
    server.next = "locked";
    await act(() => hook.result.current.session.newTask());

    await act(async () => hook.result.current.session.newPlace?.retry());

    expect(hook.result.current.session.newPlace).toBeDefined();
  });

  it("is over once the window works in another worktree", async () => {
    const hook = renderSession();
    await ready(hook);
    server.next = "locked";
    await act(() => hook.result.current.session.newTask());

    await act(() => hook.result.current.workspace.switchTo("ws-c"));

    expect(hook.result.current.session.newPlace).toBeUndefined();
  });
});
