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
import * as codingHistoryApi from "@/lib/coding-history-api";
import { sanitizePersistedWindows } from "../../hooks/workspace-persistence";
import * as diagnostics from "@/lib/client-diagnostics";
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
  windowCfg.newPlace = undefined;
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
      entries: [server.active, "ws-b", "ws-c"].map((workspaceId) => ({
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

// The window's own configuration, which outlives a reload.
const windowCfg = { newPlace: undefined as string | undefined };

function renderSession(
  location: "local" | "worktree" = "worktree",
  root = "/repo",
  selection?: string,
  onSelectionHandled?: () => void,
): RenderHookResult<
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
      root,
      location,
      selection,
      onSelectionHandled,
      savedNewPlace: windowCfg.newPlace,
      onSaveNewPlace: (value): void => {
        windowCfg.newPlace = value;
      },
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
    const report = vi.spyOn(diagnostics, "reportClientDiagnostic");
    const hook = renderSession();
    await ready(hook);
    Object.assign(server, answer);

    await act(() => hook.result.current.session.newTask());

    expect(hook.result.current.workspace.activeInstance?.workspaceId).toBe("ws-a");
    expect(hook.result.current.session.newPlace).toBeDefined();
    // One notice for one failure: the generic task sentence stays away.
    expect(hook.result.current.session.error).toBe(false);

    // A refused bind is not a bound one.
    expect(report.mock.calls.map(([note]) => note)).not.toContain(
      "[keiko] coding task held workspace bound",
    );

    Object.assign(server, { next: "healthy", refusal: undefined });
    await act(async () => hook.result.current.session.newPlace?.retry?.());

    await waitFor(() => expect(hook.result.current.session.newPlace).toBeUndefined());
    expect(hook.result.current.workspace.activeInstance?.workspaceId).toBe("ws-b");
    // A bind that succeeds ends the question by answering it, under the refusal's id.
    const under = (note: string): unknown =>
      report.mock.calls.find(([message]) => message === note)?.[1];
    expect(under("[keiko] coding task held workspace bound")).toBeDefined();
    expect(under("[keiko] coding task held workspace bound")).toEqual(
      under("[keiko] coding task new workspace not ready"),
    );
    // It does not drop the question.
    expect(report.mock.calls.map(([note]) => note)).not.toContain(
      "[keiko] coding task held workspace ended",
    );
    // Every bind call carries the refusal's id, so its server lines join the client's.
    const refusal = report.mock.calls.find(
      ([note]) => note === "[keiko] coding task new workspace not ready",
    )?.[1];
    expect(
      vi.mocked(api.provisionTaskWorkspace).mock.calls.map(([sent]) => sent.correlationId),
    ).toEqual([refusal?.correlationId, refusal?.correlationId]);
    // The retry completes the worktree already made instead of leaving it behind for another one.
    const calls = vi.mocked(api.provisionTaskWorkspace).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1]?.[0].taskId).toBe(calls[0]?.[0].taskId);
  });

  it("asks in a form the window layout saves whole", async () => {
    server.active = `ws_${"a".repeat(24)}`;
    const hook = renderSession();
    await ready(hook);
    server.next = "locked";
    expect(hook.result.current.workspace.activeInstance?.workspaceId).toBe(server.active);
    await act(() => hook.result.current.session.newTask());
    expect(hook.result.current.session.newPlace).toBeDefined();

    const [saved] = sanitizePersistedWindows([
      {
        id: "coding-1",
        type: "coding",
        x: 0,
        y: 0,
        w: 400,
        h: 300,
        z: 1,
        max: false,
        zoom: 1,
        cfg: { pendingTaskPlace: windowCfg.newPlace ?? "" },
      },
    ]);

    expect(windowCfg.newPlace).toContain(server.active);
    expect(saved?.cfg.pendingTaskPlace).toBe(windowCfg.newPlace);
  });

  it("says a new task's worktree was bound when the first try succeeds", async () => {
    const report = vi.spyOn(diagnostics, "reportClientDiagnostic");
    const hook = renderSession();
    await ready(hook);

    await act(() => hook.result.current.session.newTask());

    expect(hook.result.current.session.newPlace).toBeUndefined();
    expect(report.mock.calls).toContainEqual([
      "[keiko] coding task held workspace bound",
      { correlationId: expect.any(String) },
    ]);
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

    await act(async () => hook.result.current.session.newPlace?.retry?.());

    expect(hook.result.current.session.newPlace).toBeDefined();
    expect(hook.result.current.session.newPlace?.retry).toBeDefined();
    expect(api.provisionTaskWorkspace).toHaveBeenCalledTimes(2);
  });

  it("forgets the hold, and says so, when New task needs no worktree", async () => {
    const report = vi.spyOn(diagnostics, "reportClientDiagnostic");
    (await refusedNewTask()).unmount();
    const local = renderSession("local");
    await ready(local);

    await act(() => local.result.current.session.newTask());

    expect(windowCfg.newPlace).toBeUndefined();
    const line = (wanted: string): string | undefined =>
      report.mock.calls.find(([note]) => note === wanted)?.[1]?.correlationId;
    expect(line("[keiko] coding task held workspace ended")).toBeDefined();
    expect(line("[keiko] coding task held workspace ended")).toBe(
      line("[keiko] coding task new workspace not ready"),
    );
  });

  it("is over once the window works in another worktree", async () => {
    const hook = renderSession();
    await ready(hook);
    server.next = "locked";
    await act(() => hook.result.current.session.newTask());

    const report = vi.spyOn(diagnostics, "reportClientDiagnostic");
    await act(() => hook.result.current.workspace.switchTo("ws-c"));

    expect(report.mock.calls.map(([note]) => note)).toContain(
      "[keiko] coding task held workspace ended",
    );
    expect(hook.result.current.session.newPlace).toBeUndefined();
    expect(windowCfg.newPlace).toBeUndefined();
    await act(() => hook.result.current.workspace.switchTo("ws-a"));
    expect(hook.result.current.session.newPlace).toBeUndefined();
  });
});

type Provisioned = Awaited<ReturnType<typeof api.provisionTaskWorkspace>>;

// The next provision answers only when the test says so.
function holdProvision(): { readonly fail: () => Promise<void> } {
  let reject: ((cause: Error) => void) | undefined;
  vi.mocked(api.provisionTaskWorkspace).mockImplementationOnce(
    () =>
      new Promise<Provisioned>((_resolve, refuse) => {
        reject = refuse;
      }),
  );
  return {
    // The bind reaches the server a few microtasks after the click.
    fail: async (): Promise<void> => {
      await vi.waitFor(() => expect(reject).toBeDefined());
      reject?.(new Error("refused"));
    },
  };
}

async function refusedNewTask(): Promise<ReturnType<typeof renderSession>> {
  const hook = renderSession();
  await ready(hook);
  server.next = "locked";
  await act(() => hook.result.current.session.newTask());
  return hook;
}

describe("the hold on a new task's place (N153)", () => {
  it("restores the saved first bind without replaying New task from Coding History", async () => {
    const provision = holdProvision();
    let selection: string | undefined = "new:1";
    const consume = (): void => {
      selection = undefined;
    };
    const before = renderSession("worktree", "/repo", selection, consume);
    await ready(before);
    await waitFor(() => expect(api.provisionTaskWorkspace).toHaveBeenCalledOnce());
    expect(windowCfg.newPlace).toBeDefined();
    before.unmount();

    const after = renderSession("worktree", "/repo", selection, consume);
    await ready(after);
    await act(() => provision.fail());

    expect(api.provisionTaskWorkspace).toHaveBeenCalledOnce();
    expect(selection).toBeUndefined();
    expect(after.result.current.session.newPlace).toBeDefined();
  });

  it("survives a reload, and the retry then completes the same worktree", async () => {
    const before = await refusedNewTask();
    before.unmount();

    const after = renderSession();
    await ready(after);
    expect(after.result.current.session.newPlace).toBeDefined();

    server.next = "healthy";
    await act(async () => after.result.current.session.newPlace?.retry?.());

    expect(after.result.current.workspace.activeInstance?.workspaceId).toBe("ws-b");
    expect(after.result.current.session.newPlace).toBeUndefined();
    expect(windowCfg.newPlace).toBeUndefined();
    const calls = vi.mocked(api.provisionTaskWorkspace).mock.calls;
    expect(calls[1]?.[0]).toStrictEqual(calls[0]?.[0]);
  });

  it("is recorded before the first bind answers", async () => {
    const hook = renderSession();
    await ready(hook);
    holdProvision();

    act(() => void hook.result.current.session.newTask());

    expect(windowCfg.newPlace).toContain('"previous":"ws-a"');
    expect(hook.result.current.session.newPlace?.busy).toBe("first");
  });

  it("takes no second answer while a retry runs", async () => {
    const hook = await refusedNewTask();
    const held = holdProvision();

    act(() => hook.result.current.session.newPlace?.retry?.());
    expect(hook.result.current.session.newPlace?.busy).toBe("retry");

    await act(() => held.fail());
    await waitFor(() => expect(hook.result.current.session.newPlace?.busy).toBeUndefined());
    expect(hook.result.current.session.newPlace).toBeDefined();
  });

  it("is not raised again by a retry that a later new task replaced", async () => {
    const hook = await refusedNewTask();
    const held = holdProvision();
    act(() => hook.result.current.session.newPlace?.retry?.());
    await act(() => vi.waitFor(() => expect(api.provisionTaskWorkspace).toHaveBeenCalledTimes(2)));
    expect(hook.result.current.workspace.switching).toBe(true);

    server.next = "healthy";
    let second: Promise<void> = Promise.resolve();
    act(() => {
      second = hook.result.current.session.newTask();
    });
    await act(async () => {
      await held.fail();
      await second;
    });

    expect(hook.result.current.session.newPlace).toBeUndefined();
    expect(windowCfg.newPlace).toBeUndefined();
  });

  it("waits for a different workspace switch even while the old Retry is pending", async () => {
    const hook = await refusedNewTask();
    const older = holdProvision();
    act(() => hook.result.current.session.newPlace?.retry?.());
    await act(() => vi.waitFor(() => expect(api.provisionTaskWorkspace).toHaveBeenCalledTimes(2)));
    const heldPlace = windowCfg.newPlace;
    let release: (() => void) | undefined;
    vi.mocked(api.setActiveTaskWorkspace).mockImplementationOnce(async ({ workspaceId }) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      server.active = workspaceId;
      return view(workspaceId);
    });
    let switching = Promise.resolve(false);
    let requested = Promise.resolve();

    await act(async () => {
      switching = hook.result.current.workspace.switchTo("ws-c");
      requested = hook.result.current.session.newTask();
      await vi.waitFor(() => expect(release).toBeDefined());
    });

    const waiting = hook.result.current.session.newTaskWaiting;
    const provisionCount = vi.mocked(api.provisionTaskWorkspace).mock.calls.length;
    const savedPlace = windowCfg.newPlace;
    await act(async () => {
      await older.fail();
      release?.();
      await switching;
    });

    expect(provisionCount).toBe(2);
    expect(waiting).toBe(true);
    expect(savedPlace).toBe(heldPlace);
    await act(() => requested);
    expect(hook.result.current.workspace.activeInstance?.workspaceId).toBe("ws-c");
    expect(api.provisionTaskWorkspace).toHaveBeenCalledTimes(3);
    expect(windowCfg.newPlace).toContain('"previous":"ws-c"');
  });

  it("waits while Retry follows a failed read that left an unconfirmed checkout", async () => {
    const hook = await refusedNewTask();
    vi.mocked(api.getActiveTaskWorkspace).mockRejectedValueOnce(new Error("offline"));
    await ready(hook);
    expect(hook.result.current.workspace.readFailed).toBe(true);
    expect(hook.result.current.workspace.activeInstance?.workspaceId).toBe("ws-a");
    const heldPlace = windowCfg.newPlace;
    const older = holdProvision();
    act(() => hook.result.current.session.newPlace?.retry?.());
    await act(() => vi.waitFor(() => expect(api.provisionTaskWorkspace).toHaveBeenCalledTimes(2)));

    act(() => void hook.result.current.session.newTask());
    const waiting = hook.result.current.session.newTaskWaiting;
    const provisionCount = vi.mocked(api.provisionTaskWorkspace).mock.calls.length;
    const savedPlace = windowCfg.newPlace;
    await act(() => older.fail());

    expect(waiting).toBe(true);
    expect(provisionCount).toBe(2);
    expect(savedPlace).toBe(heldPlace);
  });

  it("stays with the newer request when an older retry fails late", async () => {
    const hook = await refusedNewTask();
    const older = holdProvision();
    act(() => hook.result.current.session.newPlace?.retry?.());
    await act(() => vi.waitFor(() => expect(api.provisionTaskWorkspace).toHaveBeenCalledTimes(2)));
    const newer = holdProvision();
    act(() => void hook.result.current.session.newTask());
    await act(() => vi.waitFor(() => expect(api.provisionTaskWorkspace).toHaveBeenCalledTimes(3)));

    await act(() => older.fail());

    expect(hook.result.current.session.newPlace?.busy).toBe("first");
    await act(() => newer.fail());
  });

  it("stays with the newer request when an older retry succeeds late", async () => {
    const hook = await refusedNewTask();
    server.next = "healthy";
    let release: (() => void) | undefined;
    vi.mocked(api.setActiveTaskWorkspace).mockImplementationOnce(async ({ workspaceId }) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return view(workspaceId);
    });
    act(() => hook.result.current.session.newPlace?.retry?.());
    await act(() => vi.waitFor(() => expect(release).toBeDefined()));
    const newer = holdProvision();
    act(() => void hook.result.current.session.newTask());
    await act(() => vi.waitFor(() => expect(api.provisionTaskWorkspace).toHaveBeenCalledTimes(3)));

    const report = vi.spyOn(diagnostics, "reportClientDiagnostic");
    await act(async () => release?.());

    expect(hook.result.current.session.newPlace?.busy).toBe("first");
    expect(windowCfg.newPlace).toBeDefined();
    // The superseded request answers nothing.
    expect(report.mock.calls.map(([note]) => note)).not.toContain(
      "[keiko] coding task held workspace bound",
    );
    await act(() => newer.fail());
  });

  it("holds without a retry when the saved entry kept no request", async () => {
    windowCfg.newPlace = '{"previous":"ws-a","correlationId":"correlation-1"}';
    const hook = renderSession("worktree", "/other");
    await ready(hook);

    expect(hook.result.current.session.newPlace).toBeDefined();
    expect(hook.result.current.session.newPlace?.retry).toBeUndefined();
    act(() => hook.result.current.session.newPlace?.keepPrevious());
    expect(hook.result.current.session.newPlace).toBeUndefined();
  });

  it("does not hold another repository", async () => {
    (await refusedNewTask()).unmount();

    const other = renderSession("worktree", "/other");
    await ready(other);

    expect(other.result.current.session.newPlace).toBeUndefined();
  });

  it("stays while a task is on screen", async () => {
    (await refusedNewTask()).unmount();
    vi.spyOn(codingHistoryApi, "fetchCodingTask").mockResolvedValue({
      task: {
        id: "chat-one",
        title: "Previous task",
        projectPath: "/repo",
        modelId: "coding",
        branch: "main",
        workspaceId: "ws-a",
        taskId: "task-ws-a",
        status: "active",
        createdAt: 1,
        updatedAt: 1,
        latestRunId: "run-one",
      },
      messages: [],
      truncated: false,
    });

    const hook = renderSession("worktree", "/repo", "chat-one");
    await ready(hook);
    await waitFor(() => expect(hook.result.current.session.detail).not.toBeNull());

    expect(hook.result.current.session.newPlace).toBeDefined();
  });

  it("does not hold a run in the person's own folder", async () => {
    (await refusedNewTask()).unmount();

    const local = renderSession("local");
    await ready(local);

    expect(local.result.current.session.newPlace).toBeUndefined();
  });

  it.each(["{", '{"previous":"ws-a"}'])("holds nothing for a damaged entry: %s", async (saved) => {
    const report = vi.spyOn(diagnostics, "reportClientDiagnostic");
    windowCfg.newPlace = saved;
    const hook = renderSession();
    await ready(hook);

    expect(hook.result.current.session.newPlace).toBeUndefined();
    expect(report.mock.calls.map(([note]) => note)).toContain(
      "[keiko] coding task held workspace entry unreadable",
    );
  });

  it("logs the refusal and the person's choice under one correlation id", async () => {
    const report = vi.spyOn(diagnostics, "reportClientDiagnostic");
    const hook = await refusedNewTask();

    act(() => hook.result.current.session.newPlace?.keepPrevious());

    const lines = report.mock.calls.filter(([note]) => /new workspace not|kept/u.test(note));
    expect(lines.map(([note]) => note)).toStrictEqual([
      "[keiko] coding task new workspace not ready",
      "[keiko] coding task previous workspace kept",
    ]);
    expect(lines[0]?.[1]?.correlationId).toBeDefined();
    expect(lines[1]?.[1]?.correlationId).toBe(lines[0]?.[1]?.correlationId);
    expect(windowCfg.newPlace).toBeUndefined();
  });
});
