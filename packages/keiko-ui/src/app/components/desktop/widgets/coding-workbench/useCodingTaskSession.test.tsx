import { StrictMode } from "react";
import { act, renderHook, waitFor, type RenderHookResult } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CodingHistoryDetail } from "@oscharko-dev/keiko-contracts/bff-wire";
import type { CodingWorkbenchRuntimeSnapshot } from "@oscharko-dev/keiko-contracts";
import { useCodingTaskSession, type CodingTaskSession } from "./useCodingTaskSession";
import type { ActiveWorkspaceApi } from "../../context/ActiveWorkspaceContext";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { notifyCodingAppSessionChanged } from "@/lib/coding-app-session-client";
import {
  CODING_HISTORY_CHANGED,
  notifyCodingHistoryRepositoryRemoved,
} from "@/lib/coding-history-events";

const scopeEffects = vi.hoisted(() => ({ deferred: false }));
vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return {
    ...react,
    useEffect: (effect: React.EffectCallback, deps?: React.DependencyList): void => {
      const delayed = scopeEffects.deferred && deps?.length === 4 && typeof deps[0] === "string";
      react.useEffect(delayed ? (): undefined => undefined : effect, deps);
    },
  };
});

const read = vi.hoisted(() => vi.fn());
const update = vi.hoisted(() => vi.fn());
vi.mock("@/lib/coding-history-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/coding-history-api")>()),
  fetchCodingTask: read,
  updateCodingTask: update,
}));
vi.mock("@/lib/client-diagnostics", () => ({ reportClientDiagnostic: vi.fn() }));

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolveFn: (value: T) => void = () => undefined;
  let rejectFn: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

const detail: CodingHistoryDetail = {
  task: {
    id: "chat-one",
    title: "Inspect",
    projectPath: "/repo",
    modelId: "coding",
    branch: "keiko/task/one",
    workspaceId: "ws-one",
    taskId: "task-one",
    status: "active",
    createdAt: 1,
    updatedAt: 1,
    latestRunId: "run-one",
  },
  messages: [],
  truncated: false,
};
function snapshot(conversationId?: string): CodingWorkbenchRuntimeSnapshot {
  return {
    schemaVersion: "1",
    state: "succeeded",
    revision: 1,
    updatedAt: "2026-09-19T10:00:00.000Z",
    runId: "run-one",
    conversationId,
  };
}

function activeWorkspace(): ActiveWorkspaceApi {
  const action = vi.fn(async () => true);
  return {
    instances: [],
    activeBinding: null,
    activeRoot: "/managed/repo",
    loading: false,
    switching: false,
    error: null,
    inventoryUnavailable: false,
    errorCode: null,
    readFailed: false,
    refresh: action,
    switchTo: action,
    clearActive: action,
    pause: action,
    resume: action,
    prepareHandoff: action,
    repair: action,
    provision: action,
    activeInstance: {
      schemaVersion: "1",
      workspaceId: "ws-one",
      taskId: "task-one",
      repositoryId: "repo-one",
      repositoryRoot: "/repo",
      baseBranch: "master",
      taskBranch: "keiko/task/one",
      managedWorktreePath: "/managed/repo",
      gitdirIdentity: "gitdir-one",
      lifecycleState: "active",
      health: "healthy",
      lock: null,
      createdAt: "2026-09-19T10:00:00.000Z",
      updatedAt: "2026-09-19T10:00:00.000Z",
      driftMarkers: [],
      recoveryHints: [],
      auditCorrelationId: "audit-one",
    },
  };
}
beforeEach(() => {
  vi.clearAllMocks();
  read.mockResolvedValue(detail);
});

function branchUpdatedInAnotherWindow(): void {
  window.dispatchEvent(
    new CustomEvent(CODING_HISTORY_CHANGED, {
      detail: { changedTaskId: detail.task.id },
    }),
  );
}

describe("confirmed task branch refresh", () => {
  beforeEach(() => {
    read.mockReset().mockResolvedValue(detail);
  });

  function renderTask(): RenderHookResult<CodingTaskSession, unknown> {
    const workspace = activeWorkspace();
    return renderHook(() =>
      useCodingTaskSession({
        snapshot: snapshot(detail.task.id),
        active: false,
        root: "/repo",
        workspace,
        selection: undefined,
      }),
    );
  }

  it("keeps the most recently read branch when an earlier window's read settles last", async () => {
    const { result } = renderTask();
    await waitFor(() => expect(result.current.detail?.task.id).toBe(detail.task.id));
    const delayed = deferred<CodingHistoryDetail>();
    const earlier = { ...detail, task: { ...detail.task, branch: "second" } };
    const latest = { ...detail, task: { ...detail.task, branch: "third" } };
    read.mockReturnValueOnce(delayed.promise).mockResolvedValueOnce(latest);
    act(branchUpdatedInAnotherWindow);
    act(branchUpdatedInAnotherWindow);
    await waitFor(() => expect(result.current.detail?.task.branch).toBe("third"));
    await act(async () => {
      delayed.resolve(earlier);
      await delayed.promise;
    });
    expect(result.current.detail?.task.branch).toBe("third");
    const renamed = { ...earlier.task, title: "Renamed in History" };
    act(() => {
      window.dispatchEvent(new CustomEvent(CODING_HISTORY_CHANGED, { detail: renamed }));
    });
    expect(result.current.detail?.task).toMatchObject({ title: renamed.title, branch: "third" });
  });

  it("lets a person retry a failed branch read without repeating the confirmation", async () => {
    const { result } = renderTask();
    await waitFor(() => expect(result.current.detail?.task.id).toBe(detail.task.id));
    read.mockRejectedValueOnce(new Error("Fixture history read failed"));
    read.mockResolvedValueOnce({ ...detail, task: { ...detail.task, branch: "new-branch" } });
    act(branchUpdatedInAnotherWindow);
    await waitFor(() => expect(result.current.error).toBe(true));
    expect(result.current.detail?.task.branch).toBe(detail.task.branch);
    act(() => result.current.retry?.());
    await waitFor(() => expect(result.current.detail?.task.branch).toBe("new-branch"));
    expect(result.current.error).toBe(false);
  });

  it.each(["initial", "refresh"])(
    "keeps a completed task closed when a branch update overtakes its %s read",
    async (stage) => {
      const delayed = deferred<CodingHistoryDetail>();
      if (stage === "initial") read.mockReturnValueOnce(delayed.promise);
      const { result } = renderTask();
      if (stage === "refresh") {
        await waitFor(() => expect(result.current.detail?.task.id).toBe(detail.task.id));
        read.mockReturnValueOnce(delayed.promise);
        act(branchUpdatedInAnotherWindow);
      }
      const previousReads = read.mock.calls.length;
      read.mockResolvedValueOnce({ ...detail, task: { ...detail.task, status: "completed" } });
      act(branchUpdatedInAnotherWindow);
      await waitFor(() => expect(read).toHaveBeenCalledTimes(previousReads + 1));
      await act(async () => {
        delayed.resolve(detail);
        await delayed.promise;
      });
      expect(result.current.pending).toBe(false);
      expect(result.current.detail).toBeNull();
      expect(result.current.conversationId).toBeUndefined();
    },
  );

  it("clears a followed task that a reload finds completed", async () => {
    const { result } = renderTask();
    await waitFor(() => expect(result.current.detail?.task.id).toBe(detail.task.id));
    read.mockResolvedValue({ ...detail, task: { ...detail.task, status: "completed" } });
    act(branchUpdatedInAnotherWindow);
    await waitFor(() => expect(result.current.detail).toBeNull());
  });

  it("retires a branch read when another window completes the task", async () => {
    const { result } = renderTask();
    await waitFor(() => expect(result.current.detail?.task.id).toBe(detail.task.id));
    const delayed = deferred<CodingHistoryDetail>();
    read.mockReturnValueOnce(delayed.promise);
    act(branchUpdatedInAnotherWindow);
    expect(result.current.pending).toBe(true);
    const completed = { ...detail.task, status: "completed" };
    act(() => {
      window.dispatchEvent(new CustomEvent(CODING_HISTORY_CHANGED, { detail: completed }));
    });
    expect(result.current.detail).toBeNull();
    await act(async () => {
      delayed.resolve({ ...detail, task: { ...detail.task, branch: "new-branch" } });
      await delayed.promise;
    });
    expect(result.current.detail).toBeNull();
    expect(result.current.pending).toBe(false);
  });
});

// #4698 review: a Chat handoff into a reused slot must not fill the composer before the history
// owner knows whether the slot's run restores a task; its first render shows nothing yet.
describe("handoff readiness of a reused slot", () => {
  function renderSlot(conversationId?: string): {
    readonly first: CodingTaskSession["handoff"] | undefined;
    readonly result: RenderHookResult<CodingTaskSession, unknown>["result"];
  } {
    let first: CodingTaskSession["handoff"] | undefined;
    const { result } = renderHook(() => {
      const session = useCodingTaskSession({
        snapshot: snapshot(conversationId),
        active: false,
        root: "/repo",
        workspace: activeWorkspace(),
        selection: undefined,
      });
      first ??= session.handoff;
      return session;
    });
    return { first, result };
  }

  it("keeps the handoff pending from the first render until the slot's task is restored", async () => {
    const read$ = deferred<CodingHistoryDetail>();
    read.mockReturnValueOnce(read$.promise);
    const { first, result } = renderSlot("chat-one");
    expect(first).toBe("pending");
    expect(result.current.handoff).toBe("pending");
    await act(async () => {
      read$.resolve(detail);
      await read$.promise;
    });
    await waitFor(() => expect(result.current.handoff).toBe("task"));
  });

  it("frees the handoff once the slot's run restores no task", async () => {
    read.mockResolvedValueOnce({ ...detail, task: { ...detail.task, status: "completed" } });
    const { first, result } = renderSlot("chat-one");
    expect(first).toBe("pending");
    await waitFor(() => expect(result.current.handoff).toBe("fresh"));
    expect(result.current.detail).toBeNull();
  });

  it("reports an unread slot when the read of its task fails", async () => {
    read.mockRejectedValueOnce(new Error("Coding task not found."));
    const { result } = renderSlot("chat-one");
    await waitFor(() => expect(result.current.handoff).toBe("unread"));
  });

  it("is fresh at once when the slot's run names no task", () => {
    const { first, result } = renderSlot(undefined);
    expect(first).toBe("fresh");
    expect(result.current.handoff).toBe("fresh");
  });
});

describe("restoring the run's task after a server restart (#4068 W9)", () => {
  it("reads the task again when the browser is paired after the first read failed", async () => {
    // The restarted server answers an unpaired caller exactly like an unknown task.
    read.mockRejectedValueOnce(new Error("Coding task not found."));
    const { result } = renderHook(() =>
      useCodingTaskSession({
        snapshot: snapshot("chat-one"),
        active: false,
        root: "/repo",
        workspace: activeWorkspace(),
        selection: undefined,
      }),
    );
    await waitFor(() => expect(result.current.pending).toBe(false));
    expect(result.current.detail).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);

    act(() => {
      notifyCodingAppSessionChanged();
    });

    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[1]?.[0]).toBe("chat-one");
  });

  it("does not read again without a pairing", async () => {
    read.mockRejectedValueOnce(new Error("Coding task not found."));
    const { result, rerender } = renderHook(() =>
      useCodingTaskSession({
        snapshot: snapshot("chat-one"),
        active: false,
        root: "/repo",
        workspace: activeWorkspace(),
        selection: undefined,
      }),
    );
    await waitFor(() => expect(result.current.pending).toBe(false));
    rerender();
    await waitFor(() => expect(result.current.pending).toBe(false));
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe("a repository removed with its Coding History (#4667)", () => {
  // The status the window read last still names the removed task's run. Once the server detached
  // the removed repository's binding, the window must neither show the task nor read it again: the
  // read can only fail, and a failure card for a removal the person asked for reads as a defect.
  it("lets go of the removed repository's task and never reads it again", async () => {
    read.mockResolvedValueOnce(detail).mockRejectedValue(new Error("Coding task not found."));
    const { result, rerender } = renderHook(
      ({ root, workspace }: { root: string | undefined; workspace: ActiveWorkspaceApi }) =>
        useCodingTaskSession({
          snapshot: snapshot("chat-one"),
          active: false,
          root,
          workspace,
          selection: undefined,
        }),
      { initialProps: { root: "/repo" as string | undefined, workspace: activeWorkspace() } },
    );
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
    act(() => {
      notifyCodingHistoryRepositoryRemoved("/repo");
    });
    rerender({
      root: undefined,
      workspace: { ...activeWorkspace(), activeInstance: null, activeRoot: null },
    });
    await waitFor(() => expect(result.current.pending).toBe(false));
    expect(result.current.detail).toBeNull();
    expect(result.current.error).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
  });

  // The first read of a window shows no task yet; a removal from another Workbench must still retire
  // it, or its late "not found" fails the window and Retry reads the deleted task again.
  it("retires a first read of the removed repository while no task is shown yet", async () => {
    const first = deferred<CodingHistoryDetail>();
    read.mockReturnValueOnce(first.promise);
    const { result } = renderHook(() =>
      useCodingTaskSession({
        snapshot: snapshot("chat-one"),
        active: false,
        root: "/repo",
        workspace: activeWorkspace(),
        selection: undefined,
      }),
    );
    await waitFor(() => expect(result.current.pending).toBe(true));
    expect(result.current.detail).toBeNull();
    act(() => {
      notifyCodingHistoryRepositoryRemoved("/repo");
    });
    // The window is free again at once: New task is no longer held by a read that cannot land.
    expect(result.current.pending).toBe(false);
    await act(async () => {
      first.reject(new Error("Coding task not found."));
      await first.promise.catch(() => undefined);
    });
    expect(result.current.error).toBe(false);
    expect(result.current.retry).toBeUndefined();
    expect(result.current.detail).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
  });

  // The retired first read named the removed task; its run must not be followed again once the
  // removal detached the workspace, or the window reads the deleted task and offers Retry.
  it("never follows the retired first read's run again once the workspace changes", async () => {
    const first = deferred<CodingHistoryDetail>();
    read.mockReturnValueOnce(first.promise).mockRejectedValue(new Error("Coding task not found."));
    const { result, rerender } = renderHook(
      ({ root, workspace }: { root: string | undefined; workspace: ActiveWorkspaceApi }) =>
        useCodingTaskSession({
          snapshot: snapshot("chat-one"),
          active: false,
          root,
          workspace,
          selection: undefined,
        }),
      { initialProps: { root: "/repo" as string | undefined, workspace: activeWorkspace() } },
    );
    await waitFor(() => expect(result.current.pending).toBe(true));
    act(() => {
      notifyCodingHistoryRepositoryRemoved("/repo");
    });
    rerender({
      root: undefined,
      workspace: { ...activeWorkspace(), activeInstance: null, activeRoot: null },
    });
    await act(async () => {
      first.reject(new Error("Coding task not found."));
      await first.promise.catch(() => undefined);
    });
    await waitFor(() => expect(result.current.pending).toBe(false));
    expect(result.current.error).toBe(false);
    expect(result.current.retry).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("lets a read in another repository go on", async () => {
    const first = deferred<CodingHistoryDetail>();
    read.mockReturnValueOnce(first.promise);
    const { result } = renderHook(() =>
      useCodingTaskSession({
        snapshot: snapshot("chat-one"),
        active: false,
        root: "/repo",
        workspace: activeWorkspace(),
        selection: undefined,
      }),
    );
    await waitFor(() => expect(result.current.pending).toBe(true));
    act(() => {
      notifyCodingHistoryRepositoryRemoved("/other");
    });
    expect(result.current.pending).toBe(true);
    await act(async () => {
      first.resolve(detail);
      await first.promise;
    });
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
    expect(result.current.pending).toBe(false);
  });

  it("frees the window when a read of the shown task is retired by the removal", async () => {
    const again = deferred<CodingHistoryDetail>();
    read.mockResolvedValueOnce(detail).mockReturnValueOnce(again.promise);
    const { result, rerender } = renderHook(
      ({ selection }: { selection: string | undefined }) =>
        useCodingTaskSession({
          snapshot: snapshot("chat-one"),
          active: false,
          root: "/repo",
          workspace: activeWorkspace(),
          selection,
        }),
      { initialProps: { selection: undefined as string | undefined } },
    );
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
    rerender({ selection: "chat-one" });
    await waitFor(() => expect(result.current.pending).toBe(true));
    act(() => {
      notifyCodingHistoryRepositoryRemoved("/repo");
    });
    expect(result.current.pending).toBe(false);
    expect(result.current.detail).toBeNull();
    await act(async () => {
      again.reject(new Error("Coding task not found."));
      await again.promise.catch(() => undefined);
    });
    expect(result.current.error).toBe(false);
    expect(result.current.pending).toBe(false);
  });

  it("keeps the task of another repository", async () => {
    const { result } = renderHook(() =>
      useCodingTaskSession({
        snapshot: snapshot("chat-one"),
        active: false,
        root: "/repo",
        workspace: activeWorkspace(),
        selection: undefined,
      }),
    );
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
    act(() => {
      notifyCodingHistoryRepositoryRemoved("/other");
    });
    expect(result.current.detail?.task.id).toBe("chat-one");
  });
});

describe("coding task selection", () => {
  it("distinguishes a returned task from another repository", async () => {
    read.mockResolvedValue({ ...detail, task: { ...detail.task, projectPath: "/other" } });
    const { result } = renderHook(() =>
      useCodingTaskSession({
        snapshot: snapshot("chat-one"),
        active: false,
        root: "/repo",
        workspace: activeWorkspace(),
        selection: undefined,
      }),
    );
    await waitFor(() => expect(result.current.pending).toBe(false));
    expect(result.current.detail).toBeNull();
    // The operator switched repository and the scope did not change meanwhile: an ordinary
    // transition on the routine info line, under the history read's own correlation, and no
    // warn/unknown diagnostic (Keiko 1.3.1 stress test, F3).
    expect(reportClientDiagnostic).toHaveBeenCalledExactlyOnceWith(
      "[keiko] coding workbench interaction: history-repository-switched",
      {
        correlationId: read.mock.calls[0]?.[1],
        codingWorkbenchInteraction: { interaction: "history-repository-switched" },
      },
    );
    expect(vi.mocked(reportClientDiagnostic).mock.calls[0]?.[1]).not.toHaveProperty(
      "codingHistoryScope",
    );
    expect(JSON.stringify(vi.mocked(reportClientDiagnostic).mock.calls)).not.toContain("/other");
  });

  it("records a returned task of another workspace as a routine switch (#4118)", async () => {
    read.mockResolvedValue({ ...detail, task: { ...detail.task, workspaceId: "ws-other" } });
    const { result } = renderHook(() =>
      useCodingTaskSession({
        snapshot: snapshot("chat-one"),
        active: false,
        root: "/repo",
        workspace: activeWorkspace(),
        selection: undefined,
      }),
    );
    await waitFor(() => expect(result.current.pending).toBe(false));
    expect(result.current.detail).toBeNull();
    expect(reportClientDiagnostic).toHaveBeenCalledExactlyOnceWith(
      "[keiko] coding workbench interaction: history-workspace-switched",
      {
        correlationId: read.mock.calls[0]?.[1],
        codingWorkbenchInteraction: { interaction: "history-workspace-switched" },
      },
    );
    expect(JSON.stringify(vi.mocked(reportClientDiagnostic).mock.calls)).not.toContain("ws-other");
  });

  it.each(["/repo", "/other-repository"])(
    "keeps an explicitly opened task visible after switching from %s",
    async (initialRoot) => {
      const original = activeWorkspace();
      if (original.activeInstance === null) throw new Error("Missing workspace fixture");
      const workspace = {
        ...original,
        activeInstance: { ...original.activeInstance, repositoryRoot: initialRoot },
      };
      const opened = { ...detail, task: { ...detail.task, id: "chat-two", workspaceId: "ws-two" } };
      read.mockResolvedValue(opened);
      const { result, rerender } = renderHook(
        ({ current }) =>
          useCodingTaskSession({
            snapshot: null,
            active: false,
            root: "/repo",
            workspace: current,
            selection: "chat-two",
          }),
        { initialProps: { current: workspace } },
      );
      await waitFor(() =>
        expect(workspace.switchTo).toHaveBeenCalledWith("ws-two", expect.any(Function)),
      );
      await waitFor(() => expect(result.current.pending).toBe(false));
      if (workspace.activeInstance === null) throw new Error("Missing workspace fixture");
      rerender({
        current: {
          ...workspace,
          activeInstance: {
            ...workspace.activeInstance,
            repositoryRoot: "/repo",
            workspaceId: "ws-two",
          },
        },
      });
      expect(result.current.conversationId).toBe("chat-two");
      expect(result.current.detail).toEqual(opened);
    },
  );

  it("clears the loaded conversation when changing workspaces within the same repository", async () => {
    const workspace = activeWorkspace();
    const { result, rerender } = renderHook(
      ({ current }) =>
        useCodingTaskSession({
          snapshot: snapshot("chat-one"),
          active: false,
          root: "/repo",
          workspace: current,
          selection: undefined,
        }),
      { initialProps: { current: workspace } },
    );
    await waitFor(() => expect(result.current.conversationId).toBe("chat-one"));
    if (workspace.activeInstance === null) throw new Error("Missing workspace fixture");
    rerender({
      current: {
        ...workspace,
        activeInstance: {
          ...workspace.activeInstance,
          repositoryRoot: "/repo",
          workspaceId: "ws-two",
          taskId: "task-two",
        },
      },
    });
    expect(result.current.detail).toBeNull();
    expect(result.current.conversationId).toBeUndefined();
    expect(result.current.visibleRun).toBe(false);
    expect(reportClientDiagnostic).toHaveBeenCalledWith(
      "[keiko] coding task history scope outcome",
      expect.objectContaining({
        correlationId: expect.any(String),
        codingHistoryScope: expect.objectContaining({
          reason: "detail-cleared",
          taskId: "chat-one",
          requestedScopeId: expect.any(String),
          currentScopeId: expect.any(String),
        }),
      }),
    );
    await waitFor(() => expect(result.current.pending).toBe(false));
    expect(result.current.detail).toBeNull();
    // The read for the new workspace returned the old workspace's task while the scope held still:
    // the operator switched workspaces, routine evidence and no warn/unknown diagnostic (#4118).
    expect(reportClientDiagnostic).toHaveBeenCalledWith(
      "[keiko] coding workbench interaction: history-workspace-switched",
      {
        correlationId: expect.any(String),
        codingWorkbenchInteraction: { interaction: "history-workspace-switched" },
      },
    );
    expect(reportClientDiagnostic).not.toHaveBeenCalledWith(
      "[keiko] coding task history scope outcome",
      expect.objectContaining({
        codingHistoryScope: expect.objectContaining({ reason: "workspace-mismatch" }),
      }),
    );
  });

  it("hides a task from the previous repository after the desktop selection changes", async () => {
    const workspace = activeWorkspace();
    const { result } = renderHook(() =>
      useCodingTaskSession({
        snapshot: snapshot("chat-one"),
        active: false,
        root: "/desktop-base",
        workspace,
        selection: undefined,
      }),
    );
    await waitFor(() => expect(result.current.pending).toBe(false));
    expect(result.current.conversationId).toBeUndefined();
    expect(result.current.visibleRun).toBe(false);
    expect(workspace.provision).not.toHaveBeenCalled();
  });

  it("keeps recovery controls reachable for a legacy run without a saved conversation", () => {
    const { result } = renderHook(() =>
      useCodingTaskSession({
        snapshot: { ...snapshot(), state: "recovery-required" },
        active: false,
        root: "/repo",
        workspace: null,
        selection: undefined,
      }),
    );
    expect(result.current.visibleRun).toBe(true);
  });

  // F30: an outcome-unknown run ends in "Interrupted". It stays in view, so its note is read, until
  // New task leaves it. The run stays reachable from Coding History and never locks the window.
  describe("leaving a recovery-required run", () => {
    const recovery = (): CodingWorkbenchRuntimeSnapshot => ({
      ...snapshot("chat-one"),
      state: "recovery-required",
    });
    const render = (
      selection?: string,
      first: CodingWorkbenchRuntimeSnapshot = recovery(),
      onDraftReset?: () => void,
    ): ReturnType<
      typeof renderHook<
        ReturnType<typeof useCodingTaskSession>,
        { readonly run: CodingWorkbenchRuntimeSnapshot | null }
      >
    > =>
      renderHook(
        ({ run }: { readonly run: CodingWorkbenchRuntimeSnapshot | null }) =>
          useCodingTaskSession({
            snapshot: run,
            active: run?.state === "running",
            root: "/repo",
            workspace: null,
            selection,
            onDraftReset,
          }),
        { initialProps: { run: first as CodingWorkbenchRuntimeSnapshot | null } },
      );

    it.each(["button", "history pick"] as const)(
      "leaves a run whose settings cannot be read at once through %s",
      async (entry) => {
        const onDraftReset = vi.fn();
        const unreadable = {
          ...recovery(),
          retryUnavailable: "start-selection-unreadable",
        } as const;
        const { result } = render(
          entry === "history pick" ? "new:1" : undefined,
          unreadable,
          onDraftReset,
        );
        if (entry === "button") {
          await act(async () => {
            await result.current.newTask();
          });
        }
        await waitFor(() => expect(onDraftReset).toHaveBeenCalledOnce());
        expect(result.current.visibleRun).toBe(false);
      },
    );

    it("lets New task detach the window from an interrupted run", async () => {
      const { result } = render();
      expect(result.current.visibleRun).toBe(true);
      await act(async () => {
        await result.current.newTask();
      });
      expect(result.current.visibleRun).toBe(false);
      expect(result.current.conversationId).toBeUndefined();
      const left = vi
        .mocked(reportClientDiagnostic)
        .mock.calls.filter(([message]) => message.endsWith("recovery-left"));
      expect(left).toEqual([
        [
          "[keiko] coding workbench interaction: recovery-left",
          {
            correlationId: expect.any(String),
            codingWorkbenchInteraction: { interaction: "recovery-left" },
          },
        ],
      ]);
    });

    it("lets a New task pick from Coding History detach the window from the recovery run", async () => {
      const { result } = render("new:1");
      await waitFor(() => expect(result.current.pending).toBe(false));
      expect(result.current.visibleRun).toBe(false);
    });

    it("follows the next run the window starts after leaving the recovery run", async () => {
      const { result, rerender } = render();
      await act(async () => {
        await result.current.newTask();
      });
      rerender({ run: { ...snapshot("chat-next"), state: "running", runId: "run-next" } });
      expect(result.current.visibleRun).toBe(true);
    });
  });

  it("does not reload a previous task after a new workspace is active", async () => {
    read.mockResolvedValue({ ...detail, task: { ...detail.task, workspaceId: "ws-previous" } });
    const { result } = renderHook(() =>
      useCodingTaskSession({
        snapshot: snapshot("chat-one"),
        active: false,
        root: "/repo",
        workspace: activeWorkspace(),
        selection: undefined,
      }),
    );
    await act(async () => Promise.resolve());
    expect(read).toHaveBeenCalledWith("chat-one", expect.any(String));
    expect(result.current.detail).toBeNull();
  });

  it("hides an unassociated finished timeline rather than attributing it to the selected repository", () => {
    const { result } = renderHook(() =>
      useCodingTaskSession({
        snapshot: snapshot(),
        active: false,
        root: "/different-repo",
        workspace: null,
        selection: undefined,
      }),
    );
    expect(result.current.visibleRun).toBe(false);
    expect(result.current.conversationId).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });

  it("continues the saved task after completion and hides it on a repository change", async () => {
    const { result, rerender } = renderHook(
      ({ root }) =>
        useCodingTaskSession({
          snapshot: snapshot("chat-one"),
          active: false,
          root,
          workspace: null,
          selection: undefined,
        }),
      { initialProps: { root: "/repo" } },
    );
    await waitFor(() => expect(result.current.conversationId).toBe("chat-one"));
    expect(result.current.visibleRun).toBe(true);
    rerender({ root: "/other" });
    expect(result.current.detail).toBeNull();
    expect(result.current.visibleRun).toBe(false);
  });

  it("rejects reopening a history entry when its managed workspace cannot be activated", async () => {
    const { result } = renderHook(() =>
      useCodingTaskSession({
        snapshot: null,
        active: false,
        root: "/repo",
        workspace: null,
        selection: "chat-one",
      }),
    );
    await waitFor(() => expect(result.current.error).toBe(true));
    expect(result.current.conversationId).toBeUndefined();
  });

  // #4491: the session bar's Try again repeats the read that failed instead of leaving only an alert.
  it("repeats the failed read on retry and clears the error first", async () => {
    const { result } = renderHook(() =>
      useCodingTaskSession({
        snapshot: null,
        active: false,
        root: "/repo",
        workspace: null,
        selection: "chat-one",
      }),
    );
    await waitFor(() => expect(result.current.error).toBe(true));
    const reads = read.mock.calls.length;
    act(() => {
      result.current.retry?.();
    });
    await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(reads));
  });

  // Review #4573 (PRRT_kwDOSqilAM69FZpQ): a failed completion's Retry is bound to the task and
  // history scope it failed in.
  describe("completion retry binding", () => {
    const workspace = activeWorkspace();
    interface Props {
      readonly root: string;
      readonly selection?: string | undefined;
    }
    async function failedCompletion(
      onLeftRun: (runId: string | undefined) => void,
    ): Promise<ReturnType<typeof renderCompletion>> {
      update.mockRejectedValue(new Error("completion failed"));
      const hook = renderCompletion(onLeftRun);
      await waitFor(() => expect(hook.result.current.detail?.task.id).toBe("chat-one"));
      await act(async () => {
        await hook.result.current.finish();
      });
      await waitFor(() => expect(hook.result.current.retry).toBeDefined());
      vi.mocked(workspace.provision).mockClear();
      return hook;
    }
    function expectWorkspaceUntouched(): void {
      expect(workspace.provision).not.toHaveBeenCalled();
      expect(workspace.clearActive).not.toHaveBeenCalled();
      expect(workspace.switchTo).not.toHaveBeenCalled();
    }
    function renderCompletion(
      onLeftRun: (runId: string | undefined) => void,
      onTaskPicked?: (taskId: string | undefined) => void,
    ): RenderHookResult<ReturnType<typeof useCodingTaskSession>, Props> {
      return renderHook(
        ({ root, selection }: Props) =>
          useCodingTaskSession({
            snapshot: null,
            active: false,
            root,
            workspace,
            selection,
            onLeftRun,
            onTaskPicked,
          }),
        { initialProps: { root: "/repo", selection: "chat-one" } as Props },
      );
    }

    it("names the task the person opened from History, once per pick", async () => {
      const picked = vi.fn();
      const { result, rerender } = renderCompletion(vi.fn(), picked);
      await waitFor(() => expect(picked).toHaveBeenCalledExactlyOnceWith("chat-one"));
      rerender({ root: "/repo", selection: "chat-one" });
      expect(picked).toHaveBeenCalledOnce();
      await act(async () => {
        await result.current.newTask();
      });
      expect(picked).toHaveBeenLastCalledWith(undefined);
    });

    it("replays the completion on retry in the same repository", async () => {
      const onLeftRun = vi.fn();
      const { result } = await failedCompletion(onLeftRun);
      expect(update).toHaveBeenCalledTimes(1);
      await act(async () => {
        result.current.retry?.();
      });
      await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    });

    it("retires the offered retry when another repository is selected and never completes the old task or resets the new draft", async () => {
      const onLeftRun = vi.fn();
      const { result, rerender } = await failedCompletion(onLeftRun);
      rerender({ root: "/other", selection: "chat-one" });
      await waitFor(() => expect(result.current.retry).toBeUndefined());
      expect(result.current.error).toBe(false);
      await act(async () => {
        result.current.retry?.();
      });
      expect(update).toHaveBeenCalledTimes(1);
      expect(onLeftRun).not.toHaveBeenCalled();
      expectWorkspaceUntouched();
    });

    it("does not provision the current repository when a completion settles after the switch", async () => {
      const onLeftRun = vi.fn();
      const gate = deferred<void>();
      update.mockReturnValue(gate.promise);
      const { result, rerender } = renderCompletion(onLeftRun);
      await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
      vi.mocked(workspace.provision).mockClear();
      let finishing: Promise<void> = Promise.resolve();
      act(() => {
        finishing = result.current.finish();
      });
      rerender({ root: "/other", selection: "chat-one" });
      await act(async () => {
        gate.resolve();
        await finishing;
      });
      expect(onLeftRun).not.toHaveBeenCalled();
      expectWorkspaceUntouched();
    });

    it("honors a completed task transition during a refresh of the same workspace", async () => {
      const completed = deferred<void>();
      update.mockReturnValueOnce(completed.promise);
      const resetDraft = vi.fn();
      const provision = vi.fn(async (): Promise<boolean> => false);
      const { result, rerender } = renderHook(
        ({ loading }: { readonly loading: boolean }) =>
          useCodingTaskSession({
            snapshot: snapshot("chat-one"),
            active: false,
            root: "/repo",
            workspace: { ...workspace, loading, provision },
            location: "worktree",
            selection: undefined,
            onDraftReset: resetDraft,
          }),
        { initialProps: { loading: false } },
      );
      await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
      let finishing: Promise<void> = Promise.resolve();
      act(() => {
        finishing = result.current.finish();
      });
      rerender({ loading: true });
      await act(async () => {
        completed.resolve();
        await finishing;
      });

      expect(update).toHaveBeenCalledWith("chat-one", { status: "completed" });
      expect(resetDraft).toHaveBeenCalledOnce();
      expect(provision).toHaveBeenCalledOnce();
    });

    it("leaves the newer draft alone when an earlier completion settles in the same checkout", async () => {
      const completed = deferred<void>();
      update.mockReturnValueOnce(completed.promise);
      const resetDraft = vi.fn();
      const { result, rerender } = renderHook(
        ({ loading }: { readonly loading: boolean }) =>
          useCodingTaskSession({
            snapshot: snapshot("chat-one"),
            active: false,
            root: "/repo",
            workspace: { ...workspace, loading },
            location: "local",
            selection: undefined,
            onDraftReset: resetDraft,
          }),
        { initialProps: { loading: true } },
      );
      await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
      let finishing = Promise.resolve();
      act(() => {
        finishing = result.current.finish();
        void result.current.newTask();
      });
      rerender({ loading: false });
      await waitFor(() => expect(resetDraft).toHaveBeenCalledOnce());
      await act(async () => {
        completed.resolve();
        await finishing;
      });
      expect(update).toHaveBeenCalledOnce();
      expect(resetDraft).toHaveBeenCalledOnce();
      expect(result.current.pending).toBe(false);
    });

    it("keeps the retry through a transient empty detail of the same scope", async () => {
      const { result } = await failedCompletion(vi.fn());
      act(() => {
        window.dispatchEvent(
          new CustomEvent("keiko:coding-history-changed", {
            detail: { ...detail.task, status: "completed" },
          }),
        );
      });
      await waitFor(() => expect(result.current.detail).toBeNull());
      expect(result.current.retry).toBeDefined();
      expect(result.current.error).toBe(true);
    });

    it("never revives a retired retry when the first repository is selected again", async () => {
      const onLeftRun = vi.fn();
      const { result, rerender } = await failedCompletion(onLeftRun);
      rerender({ root: "/other", selection: "chat-one" });
      await waitFor(() => expect(result.current.retry).toBeUndefined());
      rerender({ root: "/repo", selection: undefined });
      rerender({ root: "/repo", selection: "chat-one" });
      await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
      expect(result.current.error).toBe(false);
      // Whatever Retry offers now is the reload, never the retired completion.
      await act(async () => {
        result.current.retry?.();
      });
      expect(update).toHaveBeenCalledTimes(1);
      // The person can finish again normally.
      update.mockResolvedValue({ ...detail.task, status: "completed" });
      await act(async () => {
        await result.current.finish();
      });
      expect(update).toHaveBeenCalledTimes(2);
      expect(onLeftRun).toHaveBeenCalledTimes(1);
    });
  });

  // #3631: the host clears a consumed selection; selecting the same task again retries it.
  it("retries a failed activation when the same task is selected again", async () => {
    const { result, rerender } = renderHook(
      ({ selection }: { readonly selection: string | undefined }) =>
        useCodingTaskSession({
          snapshot: null,
          active: false,
          root: "/repo",
          workspace: null,
          selection,
        }),
      { initialProps: { selection: "chat-one" as string | undefined } },
    );
    await waitFor(() => expect(result.current.error).toBe(true));
    const reads = read.mock.calls.length;
    rerender({ selection: undefined });
    rerender({ selection: "chat-one" });
    await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(reads));
  });

  // Seen in the running app: opening the task on screen from Coding History turned its own run into
  // another task's, so its summary and tools vanished.
  it("keeps the shown task's run in view when that task is opened again", async () => {
    const { result, rerender } = renderHook(
      ({ selection }: { readonly selection: string | undefined }) =>
        useCodingTaskSession({
          snapshot: { ...snapshot("chat-one"), runId: "run-one" },
          active: false,
          root: "/repo",
          workspace: activeWorkspace(),
          selection,
        }),
      { initialProps: { selection: undefined as string | undefined } },
    );
    await waitFor(() => expect(result.current.visibleRun).toBe(true));
    const reads = read.mock.calls.length;
    rerender({ selection: "chat-one" });
    await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(reads));
    await waitFor(() => expect(result.current.pending).toBe(false));
    expect(result.current.visibleRun).toBe(true);
    expect(result.current.conversationId).toBe("chat-one");
  });

  it("no longer remembers a run as left once its task is opened again", async () => {
    const onLeftRun = vi.fn();
    const { result, rerender } = renderHook(
      ({ selection }: { readonly selection: string | undefined }) =>
        useCodingTaskSession({
          snapshot: { ...snapshot("chat-one"), runId: "run-one" },
          active: false,
          root: "/repo",
          workspace: activeWorkspace(),
          leftRun: "run-one",
          onLeftRun,
          selection,
        }),
      { initialProps: { selection: undefined as string | undefined } },
    );
    expect(result.current.visibleRun).toBe(false);
    rerender({ selection: "chat-one" });
    await waitFor(() => expect(result.current.visibleRun).toBe(true));
    expect(onLeftRun).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  // Second review: before the first status read nobody knows whose run was left.
  it.each([
    ["another task's run stays left", "chat-one", 0],
    ["the picked task's own run is left no more", "chat-two", 1],
  ])("decides with the first status read: %s", async (_name, owner, calls) => {
    const onLeftRun = vi.fn();
    const two = { ...detail, task: { ...detail.task, id: "chat-two" } };
    read.mockImplementation((id: string) => Promise.resolve(id === "chat-two" ? two : detail));
    const { result, rerender } = renderHook(
      ({ run }: { readonly run: CodingWorkbenchRuntimeSnapshot | null }) =>
        useCodingTaskSession({
          snapshot: run,
          active: false,
          root: "/repo",
          workspace: activeWorkspace(),
          leftRun: "run-one",
          onLeftRun,
          selection: "chat-two",
        }),
      { initialProps: { run: null as CodingWorkbenchRuntimeSnapshot | null } },
    );
    await waitFor(() => expect(result.current.conversationId).toBe("chat-two"));
    expect(onLeftRun).not.toHaveBeenCalled();
    rerender({ run: { ...snapshot(owner), runId: "run-one" } });
    await act(async () => Promise.resolve());
    expect(onLeftRun).toHaveBeenCalledTimes(calls);
    expect(result.current.conversationId).toBe("chat-two");
  });

  // #4271: the runtime status is the process's latest run, whatever task the window shows. A new
  // window opened from Coding History reads it only after the pick, and that settled run of
  // another task replaced the opened one ("opening loads the wrong session").
  it("keeps a task opened from Coding History when a settled run of another task arrives", async () => {
    const two = { ...detail, task: { ...detail.task, id: "chat-two", latestRunId: "run-two" } };
    read.mockImplementation((id: string) =>
      Promise.resolve(id === "chat-two" ? two : { ...detail, task: { ...detail.task, id } }),
    );
    const workspace = activeWorkspace();
    const { result, rerender } = renderHook(
      ({ run }: { readonly run: CodingWorkbenchRuntimeSnapshot | null }) =>
        useCodingTaskSession({
          snapshot: run,
          active: run?.state === "running",
          root: "/repo",
          workspace,
          selection: "chat-two",
        }),
      { initialProps: { run: null as CodingWorkbenchRuntimeSnapshot | null } },
    );
    await waitFor(() => expect(result.current.conversationId).toBe("chat-two"));
    rerender({ run: { ...snapshot("chat-latest"), runId: "run-latest" } });
    await act(async () => Promise.resolve());
    expect(read).not.toHaveBeenCalledWith("chat-latest", expect.any(String));
    expect(result.current.conversationId).toBe("chat-two");
    // The hold is recorded once per pick, body-free.
    expect(reportClientDiagnostic).toHaveBeenCalledExactlyOnceWith(
      "[keiko] coding workbench interaction: history-run-held",
      {
        correlationId: expect.any(String),
        codingWorkbenchInteraction: { interaction: "history-run-held" },
      },
    );
    expect(JSON.stringify(vi.mocked(reportClientDiagnostic).mock.calls)).not.toContain("chat-");
    // A run that becomes active afterwards owns the window again.
    rerender({ run: { ...snapshot("chat-next"), runId: "run-next", state: "running" } });
    await waitFor(() => expect(read).toHaveBeenCalledWith("chat-next", expect.any(String)));
  });

  // Review (#4271): the first status read can report the picked task's own settled run; that run
  // is the task's, so the window keeps it visible instead of holding it as another task's.
  it("keeps the picked task's own settled run visible when the first status read reports it", async () => {
    const two = { ...detail, task: { ...detail.task, id: "chat-two", latestRunId: "run-two" } };
    read.mockImplementation((id: string) =>
      Promise.resolve(id === "chat-two" ? two : { ...detail, task: { ...detail.task, id } }),
    );
    const { result, rerender } = renderHook(
      ({ run }: { readonly run: CodingWorkbenchRuntimeSnapshot | null }) =>
        useCodingTaskSession({
          snapshot: run,
          active: run?.state === "running",
          root: "/repo",
          workspace: activeWorkspace(),
          selection: "chat-two",
        }),
      { initialProps: { run: null as CodingWorkbenchRuntimeSnapshot | null } },
    );
    await waitFor(() => expect(result.current.conversationId).toBe("chat-two"));
    rerender({ run: { ...snapshot("chat-two"), runId: "run-two" } });
    await act(async () => Promise.resolve());
    expect(result.current.conversationId).toBe("chat-two");
    expect(result.current.visibleRun).toBe(true);
    expect(reportClientDiagnostic).not.toHaveBeenCalledWith(
      "[keiko] coding workbench interaction: history-run-held",
      expect.anything(),
    );
  });

  // Audit (#4271): the window's own run can settle before a status read ever sees it active; it
  // is a run after the pick, so the window follows it like any other.
  it("follows a run started after the pick even when it is first seen settled", async () => {
    const two = { ...detail, task: { ...detail.task, id: "chat-two", latestRunId: "run-two" } };
    read.mockImplementation((id: string) =>
      Promise.resolve(id === "chat-two" ? two : { ...detail, task: { ...detail.task, id } }),
    );
    const { result, rerender } = renderHook(
      ({ run }: { readonly run: CodingWorkbenchRuntimeSnapshot | null }) =>
        useCodingTaskSession({
          snapshot: run,
          active: run?.state === "running",
          root: "/repo",
          workspace: activeWorkspace(),
          selection: "chat-two",
        }),
      { initialProps: { run: null as CodingWorkbenchRuntimeSnapshot | null } },
    );
    await waitFor(() => expect(result.current.conversationId).toBe("chat-two"));
    rerender({ run: { ...snapshot("chat-latest"), runId: "run-latest" } });
    await act(async () => Promise.resolve());
    expect(result.current.conversationId).toBe("chat-two");
    rerender({ run: { ...snapshot("chat-own"), runId: "run-own" } });
    await waitFor(() => expect(read).toHaveBeenCalledWith("chat-own", expect.any(String)));
  });

  // Audit (#4271): a status read without any run already told the window there is no other run,
  // so its own first run is followed even when the next read sees it settled.
  it("follows the window's first run after a status read without any run", async () => {
    read.mockImplementation((id: string) =>
      Promise.resolve({ ...detail, task: { ...detail.task, id } }),
    );
    const { runId: _none, ...idle } = { ...snapshot(), state: "idle" as const };
    const { result, rerender } = renderHook(
      ({ run }: { readonly run: CodingWorkbenchRuntimeSnapshot | null }) =>
        useCodingTaskSession({
          snapshot: run,
          active: run?.state === "running",
          root: "/repo",
          workspace: activeWorkspace(),
          selection: "chat-two",
        }),
      { initialProps: { run: null as CodingWorkbenchRuntimeSnapshot | null } },
    );
    await waitFor(() => expect(result.current.conversationId).toBe("chat-two"));
    rerender({ run: idle });
    rerender({ run: { ...snapshot("chat-own"), runId: "run-own" } });
    await waitFor(() => expect(read).toHaveBeenCalledWith("chat-own", expect.any(String)));
    expect(reportClientDiagnostic).not.toHaveBeenCalledWith(
      "[keiko] coding workbench interaction: history-run-held",
      expect.anything(),
    );
  });

  it("keeps New task empty when a settled run of another task arrives afterwards", async () => {
    const { result, rerender } = renderHook(
      ({ run }: { readonly run: CodingWorkbenchRuntimeSnapshot | null }) =>
        useCodingTaskSession({
          snapshot: run,
          active: false,
          root: "/repo",
          workspace: null,
          selection: "new:1",
        }),
      { initialProps: { run: null as CodingWorkbenchRuntimeSnapshot | null } },
    );
    await waitFor(() => expect(result.current.pending).toBe(false));
    rerender({ run: { ...snapshot("chat-latest"), runId: "run-latest" } });
    await act(async () => Promise.resolve());
    expect(read).not.toHaveBeenCalledWith("chat-latest", expect.any(String));
    expect(result.current.conversationId).toBeUndefined();
    const held = vi
      .mocked(reportClientDiagnostic)
      .mock.calls.filter(([message]) => message.endsWith("history-run-held"));
    expect(held).toEqual([
      [
        "[keiko] coding workbench interaction: history-run-held",
        {
          correlationId: expect.any(String),
          codingWorkbenchInteraction: { interaction: "history-run-held" },
        },
      ],
    ]);
  });

  it("drops the previous conversation when reading another selected task fails", async () => {
    const workspace = activeWorkspace();
    read.mockImplementation((id: string) =>
      id === "chat-one" ? Promise.resolve(detail) : Promise.reject(new Error("Read failed")),
    );
    const { result, rerender } = renderHook(
      ({ selection }: { readonly selection: string | undefined }) =>
        useCodingTaskSession({
          snapshot: snapshot("chat-one"),
          active: false,
          root: "/repo",
          workspace,
          selection,
        }),
      { initialProps: { selection: undefined as string | undefined } },
    );
    await waitFor(() => expect(result.current.conversationId).toBe("chat-one"));
    rerender({ selection: "chat-two" });
    await waitFor(() => expect(result.current.error).toBe(true));
    expect(result.current.pending).toBe(false);
    expect(result.current.conversationId).toBeUndefined();
    expect(result.current.detail).toBeNull();
  });

  it("clears the old conversation for New task and surfaces workspace creation failure", async () => {
    const { result } = renderHook(() =>
      useCodingTaskSession({
        snapshot: snapshot("chat-one"),
        active: false,
        root: "/repo",
        workspace: null,
        selection: undefined,
      }),
    );
    await waitFor(() => expect(result.current.conversationId).toBe("chat-one"));
    await act(async () => {
      await result.current.newTask();
    });
    expect(result.current.conversationId).toBeUndefined();
    expect(result.current.visibleRun).toBe(false);
    expect(result.current.error).toBe(true);
    expect(result.current.pending).toBe(false);
  });

  it("resets the draft synchronously before awaiting new workspace creation (#3877)", async () => {
    const pending = deferred<boolean>();
    const workspace = activeWorkspace();
    vi.mocked(workspace.provision).mockReturnValue(pending.promise);
    const onDraftReset = vi.fn();
    const { result } = renderHook(() =>
      useCodingTaskSession({
        snapshot: null,
        active: false,
        root: "/repo",
        workspace,
        selection: undefined,
        onDraftReset,
      }),
    );
    let settled = false;
    let creation: Promise<void> | undefined;
    act(() => {
      creation = result.current.newTask().then((): void => {
        settled = true;
      });
    });
    expect(onDraftReset).toHaveBeenCalledOnce();
    expect(settled).toBe(false);
    expect(reportClientDiagnostic).toHaveBeenCalledWith("[keiko] coding task draft reset", {
      correlationId: expect.any(String),
      composerActivity: "coding-task-reset",
    });
    await act(async () => {
      pending.resolve(true);
      await creation;
    });
  });

  it("resets the draft through New task history selection and refuses resets during an active run (#3877)", async () => {
    const onDraftReset = vi.fn();
    const { result, rerender } = renderHook(
      ({ active, selection }) =>
        useCodingTaskSession({
          snapshot: null,
          active,
          root: "/repo",
          workspace: null,
          location: "local",
          selection,
          onDraftReset,
        }),
      { initialProps: { active: false, selection: "new:task-one" } },
    );
    await waitFor(() => expect(onDraftReset).toHaveBeenCalledOnce());
    rerender({ active: true, selection: "new:task-two" });
    await act(async () => {
      await result.current.newTask();
    });
    expect(onDraftReset).toHaveBeenCalledOnce();
  });
});

describe("a restored task that the workspace read then leaves", () => {
  it.each([
    ["keeps what was typed while the workspace was still being read", true, "", 0],
    ["keeps the saved text read before a late workspace mismatch", true, "saved", 0],
    ["keeps saved text when reading the workspace failed", true, "saved-unreadable", 0],
    ["discards saved text when leaving a confirmed task", false, "saved", 1],
    ["discards an empty composer's draft as before", true, "empty", 1],
    ["discards the draft of a task that was at home here", false, "", 1],
    ["keeps what was typed while the workspace could not be read", true, "unreadable", 0],
  ] as const)("%s", async (_name, unreadFirst, composer, resets) => {
    const onDraftReset = vi.fn();
    const onDraftHeld = vi.fn();
    const read = activeWorkspace();
    const failed = composer.endsWith("unreadable");
    const unread = { ...read, loading: !failed, readFailed: failed, activeInstance: null };
    const elsewhere = {
      ...read,
      activeInstance: { ...read.activeInstance!, workspaceId: "ws-two" },
    };
    const run = snapshot("chat-one");
    const { result, rerender } = renderHook(
      ({ workspace, draftWritten }) =>
        useCodingTaskSession({
          snapshot: run,
          active: false,
          root: "/repo",
          workspace,
          selection: undefined,
          draftWritten,
          draftEmpty: composer === "empty",
          onDraftReset,
          onDraftHeld,
        }),
      { initialProps: { workspace: unreadFirst ? unread : read, draftWritten: false } },
    );
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
    const draftWritten = composer !== "empty" && !composer.startsWith("saved");
    rerender({ workspace: unreadFirst ? unread : read, draftWritten });
    rerender({ workspace: elsewhere, draftWritten });
    await waitFor(() => expect(result.current.detail).toBeNull());
    expect(onDraftReset).toHaveBeenCalledTimes(resets);
    // Kept text is released from the task, or Start would stay refused.
    if (resets === 0) expect(onDraftHeld).toHaveBeenLastCalledWith(undefined);
  });

  it("holds the original owner's text when the restored task never belonged here", async () => {
    const read = activeWorkspace();
    const unread: ActiveWorkspaceApi = { ...read, loading: true, activeInstance: null };
    const elsewhere = {
      ...read,
      activeInstance: { ...read.activeInstance!, workspaceId: "ws-two" },
    };
    const onDraftHeld = vi.fn();
    const onDraftReset = vi.fn();
    const restored = snapshot("chat-one");
    const { result, rerender } = renderHook(
      (workspace: ActiveWorkspaceApi) =>
        useCodingTaskSession({
          snapshot: restored,
          active: false,
          root: "/repo",
          workspace,
          selection: undefined,
          heldDraftTaskId: "chat-one",
          draftEmpty: false,
          onDraftHeld,
          onDraftReset,
        }),
      { initialProps: unread },
    );
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
    rerender(elsewhere);
    await waitFor(() => expect(result.current.detail).toBeNull());
    expect(result.current.draftHeld).toBe(true);
    expect(onDraftReset).not.toHaveBeenCalled();
    expect(onDraftHeld).not.toHaveBeenCalledWith(undefined);
    rerender(read);
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
    expect(result.current.draftHeld).toBe(false);
    rerender(elsewhere);
    await waitFor(() => expect(onDraftReset).toHaveBeenCalledOnce());
  });
});

describe("leaving the shown task for another existing one", () => {
  it("preserves the current draft while another task is loading and after its read fails", async () => {
    const attempted = deferred<CodingHistoryDetail>();
    const workspace = activeWorkspace();
    const onDraftReset = vi.fn();
    const onDraftHeld = vi.fn();
    read.mockImplementation((id: string) =>
      id === "chat-two" ? attempted.promise : Promise.resolve(detail),
    );
    const { result, rerender } = renderHook(
      ({ selection }: { readonly selection: string | undefined }) =>
        useCodingTaskSession({
          snapshot: snapshot("chat-one"),
          active: false,
          root: "/repo",
          workspace,
          selection,
          onDraftReset,
          onDraftHeld,
        }),
      { initialProps: { selection: undefined as string | undefined } },
    );
    await waitFor(() => expect(result.current.conversationId).toBe("chat-one"));
    rerender({ selection: "chat-two" });
    expect(result.current.pending).toBe(true);
    expect(onDraftReset).not.toHaveBeenCalled();
    await act(async () => attempted.reject(new Error("Read failed")));
    expect(result.current.error).toBe(true);
    expect(result.current.draftHeld).toBe(true);
    expect(onDraftHeld).toHaveBeenCalledExactlyOnceWith("chat-one");
    expect(onDraftReset).not.toHaveBeenCalled();
    rerender({ selection: "chat-one" });
    await waitFor(() => expect(result.current.conversationId).toBe("chat-one"));
    expect(result.current.draftHeld).toBe(false);
    expect(onDraftReset).not.toHaveBeenCalled();
  });

  it("keeps a held draft bound to its task after the Workbench remounts", async () => {
    read.mockResolvedValue(detail);
    const onDraftReset = vi.fn();
    const workspace = activeWorkspace();
    const { result, rerender } = renderHook(
      ({ selection }: { readonly selection: string | undefined }) =>
        useCodingTaskSession({
          snapshot: null,
          active: false,
          root: "/repo",
          workspace,
          selection,
          heldDraftTaskId: "chat-one",
          onDraftReset,
        }),
      { initialProps: { selection: undefined as string | undefined } },
    );
    expect(result.current.draftHeld).toBe(true);
    rerender({ selection: "chat-one" });
    await waitFor(() => expect(result.current.conversationId).toBe("chat-one"));
    expect(result.current.draftHeld).toBe(false);
    expect(onDraftReset).not.toHaveBeenCalled();
  });

  // Review of #4923: after a reload an empty composer stayed held by the task it once belonged to,
  // with Start and the repository controls locked and nothing to continue.
  it("does not hold an empty composer for the task it once belonged to", async () => {
    const workspace = activeWorkspace();
    const { result, rerender } = renderHook(
      ({ draftEmpty }: { readonly draftEmpty: boolean }) =>
        useCodingTaskSession({
          snapshot: null,
          active: false,
          root: "/repo",
          workspace,
          selection: undefined,
          heldDraftTaskId: "chat-one",
          draftEmpty,
        }),
      { initialProps: { draftEmpty: false } },
    );
    expect(result.current.draftHeld).toBe(true);
    rerender({ draftEmpty: true });
    expect(result.current.draftHeld).toBe(false);
    // What is typed from here on belongs to no task.
    rerender({ draftEmpty: false });
    expect(result.current.draftHeld).toBe(false);
  });

  it("ends the claim on the draft once a followed run shows its task again", async () => {
    const other = {
      ...detail,
      task: { ...detail.task, id: "chat-two", projectPath: "/other", workspaceId: "ws-two" },
    };
    const first = activeWorkspace();
    const second: ActiveWorkspaceApi = {
      ...first,
      activeInstance: first.activeInstance && {
        ...first.activeInstance,
        workspaceId: "ws-two",
        repositoryRoot: "/other",
      },
    };
    const onDraftReset = vi.fn();
    const { result, rerender } = renderHook(
      ({ root, workspace, run }) =>
        useCodingTaskSession({
          snapshot: snapshot(run),
          active: false,
          root,
          workspace,
          selection: undefined,
          heldDraftTaskId: "chat-one",
          onDraftReset,
        }),
      { initialProps: { root: "/repo", workspace: first, run: "chat-one" } },
    );
    await waitFor(() => expect(result.current.conversationId).toBe("chat-one"));
    expect(result.current.draftHeld).toBe(false);
    read.mockResolvedValue(other);
    rerender({ root: "/other", workspace: second, run: "chat-one" });
    await waitFor(() => expect(result.current.detail).toBeNull());
    // Leaving the task is a new departure: its draft goes with it instead of staying held.
    expect(onDraftReset).toHaveBeenCalledOnce();
    expect(result.current.draftHeld).toBe(false);
  });

  it("keeps the text but releases the task of a removed repository", async () => {
    const workspace = activeWorkspace();
    const onDraftHeld = vi.fn();
    const onDraftReset = vi.fn();
    read.mockImplementation((id: string) =>
      id === "chat-one" ? Promise.resolve(detail) : Promise.reject(new Error("Read failed")),
    );
    const { result, rerender } = renderHook(
      ({ selection }: { readonly selection: string | undefined }) =>
        useCodingTaskSession({
          snapshot: null,
          active: false,
          root: "/repo",
          workspace,
          selection,
          onDraftHeld,
          onDraftReset,
        }),
      { initialProps: { selection: "chat-one" as string | undefined } },
    );
    await waitFor(() => expect(result.current.conversationId).toBe("chat-one"));
    rerender({ selection: "chat-two" });
    await waitFor(() => expect(result.current.error).toBe(true));
    expect(result.current.draftHeld).toBe(true);
    act(() => notifyCodingHistoryRepositoryRemoved("/repo"));
    await waitFor(() => expect(result.current.draftHeld).toBe(false));
    expect(onDraftHeld).toHaveBeenLastCalledWith(undefined);
    expect(onDraftReset).not.toHaveBeenCalled();
  });

  it("reads a remounted draft before accepting the next task and resetting it", async () => {
    const reset = vi.fn();
    const handled = vi.fn();
    const workspace = activeWorkspace();
    read.mockResolvedValue({ ...detail, task: { ...detail.task, id: "chat-two" } });
    const { result, rerender } = renderHook(
      ({ waitingForDraft }) =>
        useCodingTaskSession({
          snapshot: null,
          active: false,
          root: "/repo",
          workspace,
          selection: "chat-two",
          heldDraftTaskId: "chat-one",
          waitingForDraft,
          onSelectionHandled: handled,
          onDraftReset: reset,
        }),
      { initialProps: { waitingForDraft: true } },
    );
    expect(result.current.draftHeld).toBe(true);
    expect(read).not.toHaveBeenCalled();
    expect(handled).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();
    rerender({ waitingForDraft: false });
    await waitFor(() => expect(result.current.conversationId).toBe("chat-two"));
    expect(handled).toHaveBeenCalledOnce();
    expect(reset).toHaveBeenCalledOnce();
  });

  it("uses the later New task click when a Coding History selection is waiting for its draft", async () => {
    const reset = vi.fn();
    const handled = vi.fn();
    const workspace = activeWorkspace();
    const { result, rerender } = renderHook(
      ({ waitingForDraft }) =>
        useCodingTaskSession({
          snapshot: null,
          active: false,
          root: "/repo",
          workspace,
          location: "worktree",
          selection: "chat-two",
          waitingForDraft,
          onSelectionHandled: handled,
          onDraftReset: reset,
        }),
      { initialProps: { waitingForDraft: true } },
    );
    act(() => void result.current.newTask());
    expect(reset).not.toHaveBeenCalled();
    await act(() => rerender({ waitingForDraft: false }));
    expect(workspace.provision).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    expect(handled).toHaveBeenCalledOnce();
    expect(reset).toHaveBeenCalledOnce();
  });

  it("uses the restored run's task as draft owner before its history read has returned", async () => {
    const old = deferred<CodingHistoryDetail>();
    const workspace = activeWorkspace();
    const onDraftHeld = vi.fn();
    const onDraftReset = vi.fn();
    read.mockImplementation((id: string) =>
      id === "chat-one"
        ? old.promise
        : Promise.resolve({ ...detail, task: { ...detail.task, id } }),
    );
    const { result, rerender } = renderHook(
      ({ selection }: { readonly selection: string | undefined }) =>
        useCodingTaskSession({
          snapshot: snapshot("chat-one"),
          active: false,
          root: "/repo",
          workspace,
          selection,
          onDraftHeld,
          onDraftReset,
        }),
      { initialProps: { selection: undefined as string | undefined } },
    );
    await waitFor(() => expect(read).toHaveBeenCalledOnce());
    rerender({ selection: "chat-two" });
    await waitFor(() => expect(result.current.conversationId).toBe("chat-two"));
    await act(async () => old.resolve(detail));
    expect(onDraftHeld).toHaveBeenCalledExactlyOnceWith("chat-one");
    expect(onDraftReset).toHaveBeenCalledOnce();
    expect(result.current.conversationId).toBe("chat-two");
  });

  // Review of #4923: the slot's settled run stayed the draft's owner after the window had left it,
  // so opening a task from Coding History wiped the new task being written.
  describe("a draft that belongs to no task", () => {
    const openHistory = (): {
      readonly onDraftReset: ReturnType<typeof vi.fn<() => void>>;
      readonly onDraftHeld: ReturnType<typeof vi.fn<(taskId: string | undefined) => void>>;
      readonly hook: ReturnType<
        typeof renderHook<
          ReturnType<typeof useCodingTaskSession>,
          { readonly selection: string | undefined; readonly root: string }
        >
      >;
    } => {
      read.mockImplementation((id: string) =>
        Promise.resolve({ ...detail, task: { ...detail.task, id } }),
      );
      const workspace = activeWorkspace();
      const onDraftReset = vi.fn<() => void>();
      const onDraftHeld = vi.fn<(taskId: string | undefined) => void>();
      const hook = renderHook(
        ({ selection, root }: { readonly selection: string | undefined; readonly root: string }) =>
          useCodingTaskSession({
            snapshot: snapshot("chat-one"),
            active: false,
            root,
            workspace,
            selection,
            onDraftReset,
            onDraftHeld,
          }),
        { initialProps: { selection: undefined as string | undefined, root: "/repo" } },
      );
      return { onDraftReset, onDraftHeld, hook };
    };

    it("survives opening a task from Coding History after New task", async () => {
      const { onDraftReset, onDraftHeld, hook } = openHistory();
      const { result, rerender } = hook;
      await waitFor(() => expect(result.current.conversationId).toBe("chat-one"));
      await act(async () => {
        await result.current.newTask();
      });
      expect(onDraftReset).toHaveBeenCalledOnce();

      rerender({ selection: "chat-two", root: "/repo" });
      await waitFor(() => expect(result.current.conversationId).toBe("chat-two"));
      expect(onDraftReset).toHaveBeenCalledOnce();
      expect(onDraftHeld).not.toHaveBeenCalled();
      expect(result.current.draftHeld).toBe(false);
    });

    it("survives opening a task after a repository switch already left the shown one", async () => {
      const { onDraftReset, onDraftHeld, hook } = openHistory();
      const { result, rerender } = hook;
      await waitFor(() => expect(result.current.conversationId).toBe("chat-one"));
      rerender({ selection: undefined, root: "/other" });
      await waitFor(() => expect(onDraftReset).toHaveBeenCalledOnce());

      const reading = deferred<CodingHistoryDetail>();
      read.mockReturnValueOnce(reading.promise);
      rerender({ selection: "chat-two", root: "/other" });
      await waitFor(() => expect(read).toHaveBeenLastCalledWith("chat-two", expect.anything()));
      expect(result.current.pending).toBe(true);
      await act(async () => {
        reading.resolve({
          ...detail,
          task: { ...detail.task, id: "chat-two", projectPath: "/other" },
        });
        await reading.promise;
      });
      await waitFor(() => expect(result.current.conversationId).toBe("chat-two"));
      await waitFor(() => expect(result.current.pending).toBe(false));
      expect(onDraftReset).toHaveBeenCalledOnce();
      expect(onDraftHeld).not.toHaveBeenCalled();
    });
  });

  // Review 2026-11-29: only New task reset the draft, so a file added to one task rode along into
  // another task picked from Coding History.
  it("resets the draft when Coding History opens another task, never for the shown one", async () => {
    read.mockImplementation((id: string) =>
      Promise.resolve({ ...detail, task: { ...detail.task, id } }),
    );
    const onDraftReset = vi.fn();
    const { result, rerender } = renderHook(
      ({ selection }: { readonly selection: string | undefined }) =>
        useCodingTaskSession({
          snapshot: snapshot("chat-one"),
          active: false,
          root: "/repo",
          workspace: activeWorkspace(),
          selection,
          onDraftReset,
        }),
      { initialProps: { selection: undefined as string | undefined } },
    );
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
    expect(onDraftReset).not.toHaveBeenCalled();
    rerender({ selection: "chat-two" });
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-two"));
    expect(onDraftReset).toHaveBeenCalledOnce();
    rerender({ selection: undefined });
    rerender({ selection: "chat-two" });
    await waitFor(() => expect(read).toHaveBeenLastCalledWith("chat-two", expect.anything()));
    expect(onDraftReset).toHaveBeenCalledOnce();
  });

  // Review 2026-11-29: a repository with no remembered task hid the shown task but kept its files
  // staged, so Start there sent them into the other repository.
  it("resets the draft when a repository with no remembered task hides the shown task", async () => {
    read.mockImplementation((id: string) =>
      Promise.resolve({ ...detail, task: { ...detail.task, id } }),
    );
    const onDraftReset = vi.fn();
    const { result, rerender } = renderHook(
      ({ root }: { readonly root: string }) =>
        useCodingTaskSession({
          snapshot: snapshot("chat-one"),
          active: false,
          root,
          workspace: activeWorkspace(),
          selection: undefined,
          onDraftReset,
        }),
      { initialProps: { root: "/repo" } },
    );
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
    expect(onDraftReset).not.toHaveBeenCalled();
    rerender({ root: "/other" });
    expect(result.current.detail).toBeNull();
    expect(onDraftReset).toHaveBeenCalledOnce();
    // Back in the first repository its remembered task returns; nothing more is left behind.
    rerender({ root: "/repo" });
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
    rerender({ root: "/repo" });
    expect(onDraftReset).toHaveBeenCalledOnce();
  });

  // Audit 2026-11-29: a task shown again from the same read is left again with its new draft.
  it("leaves a task's new draft behind again once the scope shows that task again", async () => {
    const shown = { ...detail, task: { ...detail.task, id: "chat-one" } };
    read.mockResolvedValue(shown);
    const onDraftReset = vi.fn();
    const { result, rerender } = renderHook(
      ({ root }: { readonly root: string }) =>
        useCodingTaskSession({
          snapshot: snapshot("chat-one"),
          active: false,
          root,
          workspace: activeWorkspace(),
          selection: undefined,
          onDraftReset,
        }),
      { initialProps: { root: "/repo" } },
    );
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
    rerender({ root: "/other" });
    rerender({ root: "/repo" });
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
    rerender({ root: "/other" });
    expect(onDraftReset).toHaveBeenCalledTimes(2);
  });

  it("keeps a draft that belongs to no task through a repository switch", () => {
    const onDraftReset = vi.fn();
    const { rerender } = renderHook(
      ({ root }: { readonly root: string }) =>
        useCodingTaskSession({
          snapshot: null,
          active: false,
          root,
          workspace: activeWorkspace(),
          selection: undefined,
          onDraftReset,
        }),
      { initialProps: { root: "/repo" } },
    );
    rerender({ root: "/other" });
    expect(onDraftReset).not.toHaveBeenCalled();
  });

  // Audit 2026-11-29: a draft typed while no task is shown belongs to no task, so opening one keeps it.
  it("keeps a draft that belongs to no task when Coding History opens one", async () => {
    read.mockImplementation((id: string) =>
      Promise.resolve({ ...detail, task: { ...detail.task, id } }),
    );
    const onDraftReset = vi.fn();
    const { result } = renderHook(() =>
      useCodingTaskSession({
        snapshot: null,
        active: false,
        root: "/repo",
        workspace: activeWorkspace(),
        selection: "chat-two",
        onDraftReset,
      }),
    );
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-two"));
    expect(onDraftReset).not.toHaveBeenCalled();
  });
});

describe("read-only history after a refused workspace switch (#4944)", () => {
  function pick(): Parameters<typeof useCodingTaskSession>[0] & {
    workspace: ActiveWorkspaceApi;
    snapshot: CodingWorkbenchRuntimeSnapshot;
  } {
    return {
      snapshot: {
        ...snapshot("chat-one"),
        state: "recovery-required" as const,
      },
      active: false,
      root: "/repo",
      workspace: { ...activeWorkspace(), switchTo: vi.fn(async () => false) },
      selection: "chat-one",
    };
  }

  it.each(["ws-one", "ws-other"])(
    "requires activation even for an apparently bound workspace (%s)",
    async (workspaceId) => {
      const input = pick();
      const chosen = {
        ...detail,
        task: { ...detail.task, workspaceId, origin: "imported" as const },
      };
      read.mockResolvedValue(chosen);
      const { result } = renderHook(() => useCodingTaskSession(input));
      await waitFor(() => expect(result.current.preview?.detail).toEqual(chosen));
      expect(input.workspace.switchTo).toHaveBeenCalledWith(workspaceId, expect.any(Function));
      expect(result.current).toMatchObject({
        detail: null,
        conversationId: undefined,
        visibleRun: false,
        pending: false,
        error: false,
        handoff: "task",
        fork: null,
        forkTargets: [],
      });
      await act(async () => {
        result.current.beginFork();
        await result.current.continueIn({ workspaceId: "another", name: "another" });
        await result.current.finish();
      });
      expect(result.current.fork).toBeNull();
      expect(input.workspace.switchTo).toHaveBeenCalledTimes(1);
      expect(input.workspace.provision).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
      expect(reportClientDiagnostic).toHaveBeenCalledWith(
        "[keiko] coding workbench interaction: history-preview-opened",
        expect.objectContaining({
          correlationId: read.mock.calls[0]?.[1],
          codingWorkbenchInteraction: { interaction: "history-preview-opened" },
        }),
      );
    },
  );

  // #4931: the click on a task that worked in the person's own folder names no place. The server
  // refused it, the window left the other workspace, and the task waits for the answer.
  it.each([
    ["Local", "after", "ws-one", "chat-one"],
    ["Local", "before", "ws-one", "chat-one"],
    ["a new worktree", "after", "ws-new", undefined],
    ["a new worktree", "before", "ws-new", undefined],
    ["Local", "by a reload", "ws-one", "chat-one"],
    ["a new worktree", "by a reload", "ws-new", undefined],
  ])("asks where a picked task goes on: %s, settled %s", async (_answer, settles, next, shown) => {
    const refused = vi.fn();
    const onDraftReset = vi.fn();
    const onDraftHeld = vi.fn();
    const input = { ...pick(), onDraftReset, onDraftHeld };
    const settled = deferred<boolean>();
    const picks = settles !== "by a reload";
    const workspace = {
      ...input.workspace,
      switchTo: vi.fn((_id: string, onPlaceOpen?: () => void) => {
        onPlaceOpen?.();
        return settled.promise;
      }),
    };
    const bound = workspace.activeInstance;
    const at = (workspaceId: string | undefined): ActiveWorkspaceApi => ({
      ...workspace,
      activeInstance:
        bound === null || workspaceId === undefined ? null : { ...bound, workspaceId },
    });
    const { result, rerender } = renderHook(
      ({ current, picking = false }) =>
        useCodingTaskSession({
          ...input,
          // The window asks for as long as no workspace is open.
          placeOpen: current.activeInstance === null,
          // The window hands the pick over once.
          selection: picking ? input.selection : undefined,
          workspace: current,
          onPlaceRefused: refused,
        }),
      {
        initialProps: { current: at(picks ? "ws-other" : undefined), picking: picks } as {
          current: ActiveWorkspaceApi;
          picking?: boolean;
        },
      },
    );
    if (picks)
      await waitFor(() => expect(refused).toHaveBeenCalledExactlyOnceWith("/repo", "local"));
    if (settles === "after") rerender({ current: at(undefined) });
    await act(async () => settled.resolve(false));
    // A task accepted before the window sees the release is read again then: that is no answer.
    if (settles === "before") {
      rerender({ current: at(undefined) });
      await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(1));
    }
    // A second read keeps the loaded task on screen, so wait until that read has ended too.
    await waitFor(() =>
      expect(result.current).toMatchObject({
        conversationId: "chat-one",
        preview: undefined,
        error: false,
        pending: false,
      }),
    );
    onDraftReset.mockClear();
    onDraftHeld.mockClear();
    // The answer settles the question by itself, also when the background refresh fails.
    read.mockRejectedValue(new Error("Unavailable"));
    rerender({ current: at(next) });
    await waitFor(() => expect(result.current.conversationId).toBe(shown));
    expect(workspace.switchTo).toHaveBeenCalledTimes(picks ? 1 : 0);
    // What was typed beside the question stays with the answer. Later it leaves with its task.
    expect(onDraftReset).not.toHaveBeenCalled();
    // The new worktree takes the text over: no task holds it any more.
    expect(onDraftHeld.mock.calls).toEqual(shown === undefined ? [[undefined]] : []);
    rerender({ current: at("ws-later") });
    await waitFor(() => expect(result.current.conversationId).toBeUndefined());
    expect(onDraftReset).toHaveBeenCalledTimes(shown === undefined ? 0 : 1);
  });

  // Only the answer to the open question carries the text over. A question that ended without this
  // task, or one answered in another repository, says nothing about what was typed for the task.
  it.each([
    "the question was over before",
    "the answer came while the draft was loading",
    "the workspace was still being read",
    "the workspace could not be read",
    "another repository opened",
  ])("leaves the text of a task behind when %s", async (reason) => {
    const onDraftReset = vi.fn();
    const input = { ...pick(), selection: undefined, onDraftReset };
    const bound = input.workspace.activeInstance;
    const at = (workspaceId: string | undefined, root = "/repo"): ActiveWorkspaceApi => ({
      ...input.workspace,
      activeInstance:
        bound === null || workspaceId === undefined
          ? null
          : { ...bound, workspaceId, repositoryRoot: root },
      loading: workspaceId === undefined && reason === "the workspace was still being read",
      readFailed: workspaceId === undefined && reason === "the workspace could not be read",
    });
    const { result, rerender } = renderHook(
      ({ current, root = "/repo", loading = false }) =>
        useCodingTaskSession({
          ...input,
          waitingForDraft: loading,
          root,
          placeOpen: current.activeInstance === null,
          workspace: current,
        }),
      {
        initialProps: { current: at(undefined) } as {
          current: ActiveWorkspaceApi;
          root?: string;
          loading?: boolean;
        },
      },
    );
    await waitFor(() => expect(result.current.conversationId).toBe("chat-one"));
    if (reason === "another repository opened")
      rerender({ current: at("ws-new", "/elsewhere"), root: "/elsewhere" });
    else {
      if (!reason.startsWith("the workspace"))
        rerender({ current: at("ws-one"), loading: reason !== "the question was over before" });
      rerender({ current: at("ws-new") });
    }
    await waitFor(() => expect(result.current.conversationId).toBeUndefined());
    expect(onDraftReset).toHaveBeenCalledOnce();
  });

  it("keeps the transcript after a failed retry until a fresh activation succeeds", async () => {
    const input = pick();
    const { result } = renderHook(() => useCodingTaskSession(input));
    await waitFor(() => expect(result.current.preview?.detail).toEqual(detail));
    read.mockRejectedValueOnce(new Error("Unavailable"));
    act(() => result.current.retry?.());
    await waitFor(() => expect(result.current.error).toBe(true));
    expect(result.current.preview?.detail).toEqual(detail);
    expect(result.current.conversationId).toBeUndefined();
    vi.mocked(input.workspace.switchTo).mockResolvedValueOnce(true);
    act(() => result.current.retry?.());
    await waitFor(() => expect(result.current.conversationId).toBe("chat-one"));
    expect(result.current.preview).toBeUndefined();
    expect(input.workspace.switchTo).toHaveBeenCalledTimes(2);
  });

  it("holds the picked task through initial binding and a settled status for that same task", async () => {
    const input = pick();
    const pending = deferred<CodingHistoryDetail>();
    const handled = vi.fn();
    read.mockReturnValue(pending.promise);
    const { result, rerender } = renderHook(
      ({ loading, settled }) =>
        useCodingTaskSession({
          ...input,
          snapshot: settled ? input.snapshot : null,
          workspace: { ...input.workspace, loading },
          onSelectionHandled: handled,
        }),
      { initialProps: { loading: true, settled: false } },
    );
    expect(handled).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    rerender({ loading: false, settled: false });
    expect(handled).toHaveBeenCalledTimes(1);
    rerender({ loading: false, settled: true });
    const completed = { ...detail, task: { ...detail.task, status: "completed" as const } };
    await act(async () => pending.resolve(completed));
    expect(read).toHaveBeenCalledTimes(1);
    expect(result.current.preview?.detail).toEqual(completed);
    expect(result.current.detail).toBeNull();
  });

  it.each(["close", "removal", "scope"])(
    "retires the preview and its retry on %s",
    async (reason) => {
      const input = pick();
      const { result, rerender } = renderHook(
        ({ root }) => useCodingTaskSession({ ...input, root }),
        { initialProps: { root: "/repo" } },
      );
      await waitFor(() => expect(result.current.preview?.detail).toEqual(detail));
      const retry = result.current.retry;
      if (reason === "scope") {
        rerender({ root: "/other" });
        rerender({ root: "/repo" });
      } else if (reason === "removal") act(() => notifyCodingHistoryRepositoryRemoved("/repo"));
      else act(() => result.current.preview?.close());
      expect(result.current.preview).toBeUndefined();
      expect(result.current.retry).toBeUndefined();
      act(() => retry?.());
      expect(read).toHaveBeenCalledTimes(1);
      expect(input.workspace.switchTo).toHaveBeenCalledTimes(1);
    },
  );

  it("drops a late refusal when another task has been selected", async () => {
    const input = pick();
    const activation = deferred<boolean>();
    vi.mocked(input.workspace.switchTo)
      .mockReturnValueOnce(activation.promise)
      .mockResolvedValueOnce(true);
    const { result, rerender } = renderHook(
      ({ selection }) => useCodingTaskSession({ ...input, selection }),
      { initialProps: { selection: "chat-one" } },
    );
    await waitFor(() => expect(input.workspace.switchTo).toHaveBeenCalledTimes(1));
    read.mockResolvedValueOnce({ ...detail, task: { ...detail.task, id: "chat-two" } });
    rerender({ selection: "chat-two" });
    await waitFor(() => expect(result.current.conversationId).toBe("chat-two"));
    await act(async () => activation.resolve(false));
    expect(result.current.preview).toBeUndefined();
    expect(result.current.conversationId).toBe("chat-two");
  });
});

describe("pending history activation scope", () => {
  it("rejects a stale selection before passive scope effects run", async () => {
    const workspace = activeWorkspace();
    if (workspace.activeInstance === null) throw new Error("Missing fixture");
    const pending = deferred<CodingHistoryDetail>();
    read.mockReturnValue(pending.promise);
    const { result, rerender } = renderHook(
      ({ current }) =>
        useCodingTaskSession({
          snapshot: null,
          active: false,
          root: "/repo",
          workspace: current,
          selection: "chat-one",
        }),
      { initialProps: { current: workspace } },
    );
    scopeEffects.deferred = true;
    try {
      rerender({
        current: {
          ...workspace,
          activeInstance: { ...workspace.activeInstance, workspaceId: "ws-external" },
        },
      });
      await act(async () => pending.resolve(detail));
      expect(workspace.switchTo).not.toHaveBeenCalled();
      expect(result.current.detail).toBeNull();
    } finally {
      scopeEffects.deferred = false;
    }
  });

  it.each([false, true])(
    "does not override an external workspace switch (return=%s)",
    async (returnToSource) => {
      const workspace = activeWorkspace();
      if (workspace.activeInstance === null) throw new Error("Missing workspace fixture");
      const pending = deferred<CodingHistoryDetail>();
      read.mockReturnValue(pending.promise);
      const { result, rerender } = renderHook(
        ({ current }) =>
          useCodingTaskSession({
            snapshot: null,
            active: false,
            root: "/repo",
            workspace: current,
            selection: "chat-one",
          }),
        { initialProps: { current: workspace } },
      );
      expect(result.current.pending).toBe(true);
      rerender({
        current: {
          ...workspace,
          activeInstance: {
            ...workspace.activeInstance,
            workspaceId: "ws-external",
          },
        },
      });
      if (returnToSource) rerender({ current: workspace });
      await act(async () => pending.resolve(detail));
      expect(workspace.switchTo).not.toHaveBeenCalled();
      expect(result.current.detail).toBeNull();
      expect(result.current.pending).toBe(false);
      expect(result.current.error).toBe(false);
    },
  );

  it("does not reactivate a task after changing the unbound project root", async () => {
    const workspace = { ...activeWorkspace(), activeInstance: null };
    const pending = deferred<CodingHistoryDetail>();
    read.mockReturnValue(pending.promise);
    const { result, rerender } = renderHook(
      ({ root }) =>
        useCodingTaskSession({
          snapshot: null,
          active: false,
          root,
          workspace,
          selection: "chat-one",
        }),
      { initialProps: { root: "/repo" } },
    );
    rerender({ root: "/other" });
    await act(async () => pending.resolve(detail));
    expect(workspace.switchTo).not.toHaveBeenCalled();
    expect(result.current.detail).toBeNull();
    expect(result.current.pending).toBe(false);
  });

  // #4271: React mounts a new window twice in development (StrictMode); the remount discarded the
  // pick's read as stale and never read it again, so the window stayed on "Loading task…".
  it("opens a task picked from Coding History when the window mounts twice", async () => {
    const workspace = activeWorkspace();
    const handled = vi.fn();
    const { result } = renderHook(
      () =>
        useCodingTaskSession({
          snapshot: null,
          active: false,
          root: "/repo",
          workspace,
          selection: "chat-one",
          onSelectionHandled: handled,
        }),
      { wrapper: StrictMode },
    );
    await waitFor(() => expect(result.current.conversationId).toBe("chat-one"));
    expect(result.current.pending).toBe(false);
    expect(workspace.switchTo).toHaveBeenCalledWith("ws-one", expect.any(Function));
  });

  it("requests one new workspace for New task when the window mounts twice", async () => {
    const workspace = activeWorkspace();
    const { result } = renderHook(
      () =>
        useCodingTaskSession({
          snapshot: null,
          active: false,
          root: "/repo",
          workspace,
          selection: "new:1",
        }),
      { wrapper: StrictMode },
    );
    await waitFor(() => expect(result.current.pending).toBe(false));
    expect(workspace.provision).toHaveBeenCalledOnce();
  });

  it("opens a later New task from Coding History after the earlier workspace binds", async () => {
    const workspace = activeWorkspace();
    const first = deferred<boolean>();
    const handled = vi.fn();
    vi.mocked(workspace.provision).mockReturnValueOnce(first.promise);
    const { result, rerender } = renderHook(
      ({ selection }: { readonly selection?: string }) =>
        useCodingTaskSession({
          snapshot: null,
          active: false,
          root: "/repo",
          workspace,
          location: "worktree",
          selection,
          onSelectionHandled: handled,
        }),
      { initialProps: {} },
    );
    act(() => void result.current.newTask());
    expect(workspace.provision).toHaveBeenCalledOnce();
    rerender({ selection: "new:later" });
    expect(handled).not.toHaveBeenCalled();
    await act(async () => first.resolve(true));
    expect(handled).toHaveBeenCalledOnce();
    expect(workspace.provision).toHaveBeenCalledTimes(2);
    expect(result.current.pending).toBe(false);
  });

  it.each(["loading", "switching"] as const)(
    "waits for the verified worktree before a direct New task (%s)",
    async (phase) => {
      const provision = vi.fn(async (): Promise<boolean> => false);
      const workspace = { ...activeWorkspace(), provision };
      const resetDraft = vi.fn();
      const savePlace = vi.fn();
      const { result, rerender } = renderHook(
        ({ verifying }: { readonly verifying: boolean }) =>
          useCodingTaskSession({
            snapshot: null,
            active: false,
            root: "/repo",
            workspace: {
              ...workspace,
              activeInstance: verifying ? null : workspace.activeInstance,
              [phase]: verifying,
            },
            location: "worktree",
            placeOpen: verifying,
            selection: undefined,
            onDraftReset: resetDraft,
            onSaveNewPlace: savePlace,
          }),
        { initialProps: { verifying: true } },
      );

      let requested = Promise.resolve();
      act(() => {
        requested = result.current.newTask();
      });
      expect(resetDraft).not.toHaveBeenCalled();
      expect(result.current.newTaskWaiting).toBe(true);
      expect(result.current.newTaskPending).toBe(true);
      expect(provision).not.toHaveBeenCalled();

      rerender({ verifying: false });
      await act(() => requested);

      expect(result.current.newTaskWaiting).toBe(false);
      expect(result.current.newTaskPending).toBe(false);
      expect(resetDraft).toHaveBeenCalledOnce();
      expect(provision).toHaveBeenCalledOnce();
      expect(savePlace).toHaveBeenCalledWith(expect.stringContaining('"previous":"ws-one"'));
      expect(result.current.newPlace).toBeDefined();
    },
  );

  it("writes no workspace for New task while the window asks where to work", async () => {
    const workspace = activeWorkspace();
    const handled = vi.fn();
    const resetDraft = vi.fn();
    const { result } = renderHook(() =>
      useCodingTaskSession({
        snapshot: null,
        active: false,
        root: "/other",
        location: "worktree",
        placeOpen: true,
        workspace,
        selection: "new:1",
        onSelectionHandled: handled,
        onDraftReset: resetDraft,
      }),
    );
    await waitFor(() => expect(handled).toHaveBeenCalled());
    await waitFor(() => expect(result.current.pending).toBe(false));
    expect(resetDraft).toHaveBeenCalledOnce();
    expect(workspace.provision).not.toHaveBeenCalled();
    expect(workspace.clearActive).not.toHaveBeenCalled();
  });

  it("does not switch the global workspace after the workbench unmounts", async () => {
    const workspace = activeWorkspace();
    const pending = deferred<CodingHistoryDetail>();
    read.mockReturnValue(pending.promise);
    const { unmount } = renderHook(() =>
      useCodingTaskSession({
        snapshot: null,
        active: false,
        root: "/repo",
        workspace,
        selection: "chat-one",
      }),
    );
    unmount();
    await act(async () => pending.resolve(detail));
    expect(workspace.switchTo).not.toHaveBeenCalled();
  });
});

describe("history activation settlement", () => {
  it.each(["ws-one", "ws-external"])(
    "handles the switch acknowledgement in %s",
    async (workspaceId) => {
      const switching = deferred<boolean>();
      const workspace = { ...activeWorkspace(), switchTo: vi.fn(() => switching.promise) };
      if (workspace.activeInstance === null) throw new Error("Missing workspace fixture");
      const { result, rerender } = renderHook(
        ({ current }) =>
          useCodingTaskSession({
            snapshot: null,
            active: false,
            root: "/repo",
            workspace: current,
            selection: "chat-one",
          }),
        {
          initialProps: {
            current: {
              ...workspace,
              activeInstance: {
                ...workspace.activeInstance,
                workspaceId: "ws-source",
              },
            },
          },
        },
      );
      await waitFor(() =>
        expect(workspace.switchTo).toHaveBeenCalledWith("ws-one", expect.any(Function)),
      );
      rerender({
        current: { ...workspace, activeInstance: { ...workspace.activeInstance, workspaceId } },
      });
      await act(async () => switching.resolve(true));
      expect(result.current.pending).toBe(false);
      expect(result.current.error).toBe(false);
      if (workspaceId === "ws-one") expect(result.current.detail).toEqual(detail);
      else {
        expect(result.current.detail).toBeNull();
        expect(reportClientDiagnostic).toHaveBeenCalledWith(
          "[keiko] coding task history scope outcome",
          expect.objectContaining({
            correlationId: expect.any(String),
            codingHistoryScope: expect.objectContaining({
              reason: "activation-superseded",
              taskId: "chat-one",
              requestedScopeId: expect.any(String),
              currentScopeId: expect.any(String),
            }),
          }),
        );
      }
    },
  );

  it("records clearing a completed historical task without a live snapshot", async () => {
    const workspace = activeWorkspace();
    if (workspace.activeInstance === null) throw new Error("Missing workspace fixture");
    const { result, rerender } = renderHook(
      ({ current }) =>
        useCodingTaskSession({
          snapshot: null,
          active: false,
          root: "/repo",
          workspace: current,
          selection: "chat-one",
        }),
      { initialProps: { current: workspace } },
    );
    await waitFor(() => expect(result.current.detail).toEqual(detail));
    vi.mocked(reportClientDiagnostic).mockClear();
    rerender({
      current: {
        ...workspace,
        activeInstance: { ...workspace.activeInstance, workspaceId: "ws-two" },
      },
    });
    expect(result.current.detail).toBeNull();
    expect(reportClientDiagnostic).toHaveBeenCalledExactlyOnceWith(
      "[keiko] coding task history scope outcome",
      expect.objectContaining({
        correlationId: expect.any(String),
        codingHistoryScope: expect.objectContaining({
          reason: "detail-cleared",
          taskId: "chat-one",
          requestedScopeId: expect.any(String),
          currentScopeId: expect.any(String),
        }),
      }),
    );
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("does not restore history after the active workspace is cleared during its switch", async () => {
    const switching = deferred<boolean>();
    const workspace = { ...activeWorkspace(), switchTo: vi.fn(() => switching.promise) };
    const { result, rerender } = renderHook(
      ({ current }: { current: ActiveWorkspaceApi }) =>
        useCodingTaskSession({
          snapshot: null,
          active: false,
          root: "/repo",
          workspace: current,
          selection: "chat-one",
        }),
      { initialProps: { current: workspace } },
    );
    await waitFor(() =>
      expect(workspace.switchTo).toHaveBeenCalledWith("ws-one", expect.any(Function)),
    );
    rerender({ current: { ...workspace, activeInstance: null } });
    await act(async () => switching.resolve(true));
    expect(result.current.detail).toBeNull();
    expect(result.current.pending).toBe(false);
    expect(reportClientDiagnostic).toHaveBeenCalledWith(
      "[keiko] coding task history scope outcome",
      expect.objectContaining({
        correlationId: expect.any(String),
        codingHistoryScope: expect.objectContaining({
          reason: "activation-superseded",
          taskId: "chat-one",
          requestedScopeId: expect.any(String),
          currentScopeId: expect.any(String),
        }),
      }),
    );
  });

  it("discards a late fetch failure after the operator changed projects", async () => {
    const pending = deferred<CodingHistoryDetail>();
    read.mockReturnValue(pending.promise);
    const { result, rerender } = renderHook(
      ({ root }) =>
        useCodingTaskSession({
          snapshot: null,
          active: false,
          root,
          workspace: null,
          selection: "chat-one",
        }),
      { initialProps: { root: "/repo" } },
    );
    rerender({ root: "/other" });
    await act(async () => pending.reject(new Error("private server response")));
    expect(result.current.error).toBe(false);
    expect(result.current.pending).toBe(false);
    expect(reportClientDiagnostic).toHaveBeenCalledWith(
      "[keiko] coding task history scope outcome",
      expect.objectContaining({
        correlationId: expect.any(String),
        codingHistoryScope: expect.objectContaining({
          reason: "activation-cancelled",
          taskId: "chat-one",
          requestedScopeId: expect.any(String),
          currentScopeId: expect.any(String),
        }),
      }),
    );
    expect(vi.mocked(reportClientDiagnostic).mock.calls.at(-1)?.[1]?.correlationId).toBe(
      read.mock.calls[0]?.[1],
    );
    const scope = vi.mocked(reportClientDiagnostic).mock.calls.at(-1)?.[1]?.codingHistoryScope;
    expect(scope?.requestedScopeId).not.toBe(scope?.currentScopeId);

    expect(JSON.stringify(vi.mocked(reportClientDiagnostic).mock.calls)).not.toContain(
      "private server response",
    );
  });
});

describe("a followed run's revision bumps refresh the task in the background", () => {
  function running(revision: number): CodingWorkbenchRuntimeSnapshot {
    return { ...snapshot("chat-one"), state: "running", revision };
  }

  function renderRevisions(): {
    readonly result: { readonly current: ReturnType<typeof useCodingTaskSession> };
    readonly rerender: (props: { revision: number }) => void;
  } {
    return renderHook(
      ({ revision }: { revision: number }) =>
        useCodingTaskSession({
          snapshot: running(revision),
          active: true,
          root: "/repo",
          workspace: activeWorkspace(),
          selection: undefined,
        }),
      { initialProps: { revision: 1 } },
    );
  }

  it("never shows the loading state again and reads a bounded number of times", async () => {
    const { result, rerender } = renderRevisions();
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
    const pendingStates: boolean[] = [];
    const history = vi.fn();
    window.addEventListener("keiko:coding-history-changed", history);
    for (let revision = 2; revision <= 21; revision += 1) {
      rerender({ revision });
      pendingStates.push(result.current.pending);
    }
    await waitFor(() => expect(result.current.pending).toBe(false));
    window.removeEventListener("keiko:coding-history-changed", history);
    expect(pendingStates).not.toContain(true);
    expect(read.mock.calls.length).toBeLessThanOrEqual(4);
    expect(history.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it("drops a queued refresh once a task is picked from Coding History", async () => {
    const { result, rerender } = renderHook(
      ({ revision, selection }: { revision: number; selection: string | undefined }) =>
        useCodingTaskSession({
          snapshot: running(revision),
          active: false,
          root: "/repo",
          workspace: activeWorkspace(),
          selection,
        }),
      { initialProps: { revision: 1, selection: undefined as string | undefined } },
    );
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
    const inflight = deferred<CodingHistoryDetail>();
    read.mockReturnValueOnce(inflight.promise);
    rerender({ revision: 2, selection: undefined });
    rerender({ revision: 3, selection: undefined });
    const picked: CodingHistoryDetail = {
      ...detail,
      task: { ...detail.task, id: "chat-two", latestRunId: "run-two" },
    };
    read.mockResolvedValueOnce(picked);
    rerender({ revision: 3, selection: "chat-two" });
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-two"));
    await act(async () => {
      inflight.resolve(detail);
      await inflight.promise;
    });
    await waitFor(() => expect(result.current.pending).toBe(false));
    expect(read.mock.calls.map(([id]: unknown[]) => id)).toEqual([
      "chat-one",
      "chat-one",
      "chat-two",
    ]);
    expect(result.current.detail?.task.id).toBe("chat-two");
  });

  it("raises no error when a background read fails", async () => {
    const { result, rerender } = renderRevisions();
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
    read.mockRejectedValue(new Error("temporarily unavailable"));
    const history = vi.fn();
    window.addEventListener("keiko:coding-history-changed", history);
    rerender({ revision: 2 });
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(reportClientDiagnostic).toHaveBeenCalled());
    window.removeEventListener("keiko:coding-history-changed", history);
    expect(result.current.error).toBe(false);
    expect(result.current.detail?.task.id).toBe("chat-one");
    expect(history).not.toHaveBeenCalled();
  });
});

describe("a task the person left stays left after a reload (#4491)", () => {
  function render(input: {
    leftRun?: string;
    onLeftRun?: (runId: string | undefined) => void;
  }): ReturnType<typeof renderHook<ReturnType<typeof useCodingTaskSession>, unknown>> {
    return renderHook(() =>
      useCodingTaskSession({
        snapshot: snapshot("chat-one"),
        active: false,
        root: "/repo",
        workspace: activeWorkspace(),
        selection: undefined,
        location: "local",
        ...input,
      }),
    );
  }

  it("does not follow a run back into its completed task", async () => {
    read.mockResolvedValue({ ...detail, task: { ...detail.task, status: "completed" } });
    const { result } = render({});
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.pending).toBe(false));
    expect(result.current.detail).toBeNull();
    expect(result.current.conversationId).toBeUndefined();
  });

  it("remembers the run the person left with New task and does not follow it on the next mount", async () => {
    const onLeftRun = vi.fn();
    const first = render({ onLeftRun });
    await waitFor(() => expect(first.result.current.detail?.task.id).toBe("chat-one"));
    await act(async () => {
      await first.result.current.newTask();
    });
    expect(onLeftRun).toHaveBeenCalledWith("run-one");
    first.unmount();
    read.mockClear();
    const second = render({ leftRun: "run-one" });
    await waitFor(() => expect(second.result.current.pending).toBe(false));
    expect(read).not.toHaveBeenCalled();
    expect(second.result.current.detail).toBeNull();
    expect(second.result.current.conversationId).toBeUndefined();
  });
});

describe("switching back to a repository shows its open task (#4491)", () => {
  function workspaceOf(workspaceId: string, root: string): ActiveWorkspaceApi {
    const base = activeWorkspace();
    if (base.activeInstance === null) throw new Error("fixture has an active instance");
    return {
      ...base,
      activeInstance: { ...base.activeInstance, workspaceId, repositoryRoot: root },
    };
  }
  const other: CodingHistoryDetail = {
    ...detail,
    task: {
      ...detail.task,
      id: "chat-two",
      projectPath: "/repo-b",
      workspaceId: "ws-two",
      latestRunId: "run-two",
    },
  };

  it("restores the first repository's task after a run in the second one", async () => {
    read.mockImplementation((id: string) => Promise.resolve(id === "chat-two" ? other : detail));
    const first = { snapshot: snapshot("chat-one"), root: "/repo", workspace: activeWorkspace() };
    const second = {
      snapshot: { ...snapshot("chat-two"), runId: "run-two" },
      root: "/repo-b",
      workspace: workspaceOf("ws-two", "/repo-b"),
    };
    const { result, rerender } = renderHook(
      (props: typeof first) =>
        useCodingTaskSession({ ...props, active: false, selection: undefined }),
      { initialProps: first },
    );
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
    rerender(second);
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-two"));
    rerender({ ...first, snapshot: second.snapshot });
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
    expect(result.current.conversationId).toBe("chat-one");
  });

  it("does not restore a task the person left with New task", async () => {
    read.mockImplementation((id: string) => Promise.resolve(id === "chat-two" ? other : detail));
    const first = { snapshot: snapshot("chat-one"), root: "/repo", workspace: activeWorkspace() };
    const second = {
      snapshot: { ...snapshot("chat-two"), runId: "run-two" },
      root: "/repo-b",
      workspace: workspaceOf("ws-two", "/repo-b"),
    };
    const { result, rerender } = renderHook(
      (props: typeof first) =>
        useCodingTaskSession({
          ...props,
          active: false,
          selection: undefined,
          location: "local",
        }),
      { initialProps: first },
    );
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
    await act(async () => {
      await result.current.newTask();
    });
    rerender(second);
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-two"));
    rerender({ ...first, snapshot: second.snapshot });
    await waitFor(() => expect(result.current.pending).toBe(false));
    expect(result.current.detail).toBeNull();
  });
});

describe("an update of the displayed task (#4491)", () => {
  it("shows a rename made in Coding History without reading the task again", async () => {
    const { result } = renderHook(() =>
      useCodingTaskSession({
        snapshot: snapshot("chat-one"),
        active: false,
        root: "/repo",
        workspace: activeWorkspace(),
        selection: undefined,
      }),
    );
    await waitFor(() => expect(result.current.detail?.task.title).toBe("Inspect"));
    read.mockClear();
    act(() => {
      window.dispatchEvent(
        new CustomEvent("keiko:coding-history-changed", {
          detail: { ...detail.task, title: "Renamed" },
        }),
      );
    });
    expect(result.current.detail?.task.title).toBe("Renamed");
    act(() => {
      window.dispatchEvent(
        new CustomEvent("keiko:coding-history-changed", {
          detail: { ...detail.task, id: "chat-other", title: "Other" },
        }),
      );
    });
    expect(result.current.detail?.task.title).toBe("Renamed");
    expect(read).not.toHaveBeenCalled();
  });
});

describe("a Coding History pick while a run is active (#4491)", () => {
  it("keeps the running task on display and opens the pick once the run has ended", async () => {
    const picked: CodingHistoryDetail = {
      ...detail,
      task: { ...detail.task, id: "chat-two", projectPath: "/repo-b", latestRunId: "run-two" },
    };
    read.mockImplementation((id: string) => Promise.resolve(id === "chat-two" ? picked : detail));
    const running = { ...snapshot("chat-one"), state: "running" as const };
    interface Props {
      readonly root: string;
      readonly selection: string | undefined;
      readonly active: boolean;
    }
    const initialProps: Props = { root: "/repo", selection: undefined, active: true };
    const { result, rerender } = renderHook(
      (props: Props) =>
        useCodingTaskSession({
          ...props,
          snapshot: props.active ? running : snapshot("chat-one"),
          workspace: activeWorkspace(),
        }),
      { initialProps },
    );
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
    rerender({ root: "/repo-b", selection: "chat-two", active: true });
    expect(result.current.detail?.task.id).toBe("chat-one");
    rerender({ root: "/repo-b", selection: "chat-two", active: false });
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-two"));
  });
});

describe("completed tasks and the current task (#4491 audit)", () => {
  const completed: CodingHistoryDetail = {
    ...detail,
    task: { ...detail.task, status: "completed" },
  };
  const other: CodingHistoryDetail = {
    ...detail,
    task: {
      ...detail.task,
      id: "chat-two",
      projectPath: "/repo-b",
      workspaceId: "ws-two",
      latestRunId: "run-two",
    },
  };
  function workspaceOf(workspaceId: string, root: string): ActiveWorkspaceApi {
    const base = activeWorkspace();
    if (base.activeInstance === null) throw new Error("fixture has an active instance");
    return {
      ...base,
      activeInstance: { ...base.activeInstance, workspaceId, repositoryRoot: root },
    };
  }
  function readsOf(id: string): number {
    return read.mock.calls.filter((call: unknown[]) => call[0] === id).length;
  }
  function switching(): {
    readonly first: {
      snapshot: CodingWorkbenchRuntimeSnapshot;
      root: string;
      workspace: ActiveWorkspaceApi;
    };
    readonly second: {
      snapshot: CodingWorkbenchRuntimeSnapshot;
      root: string;
      workspace: ActiveWorkspaceApi;
    };
  } {
    return {
      first: { snapshot: snapshot("chat-one"), root: "/repo", workspace: activeWorkspace() },
      second: {
        snapshot: { ...snapshot("chat-two"), runId: "run-two" },
        root: "/repo-b",
        workspace: workspaceOf("ws-two", "/repo-b"),
      },
    };
  }

  it("keeps a completed task picked from Coding History once its run is followed", async () => {
    read.mockResolvedValue(completed);
    const { result, rerender } = renderHook(
      ({ run }: { readonly run: CodingWorkbenchRuntimeSnapshot | null }) =>
        useCodingTaskSession({
          snapshot: run,
          active: false,
          root: "/repo",
          workspace: activeWorkspace(),
          selection: "chat-one",
        }),
      { initialProps: { run: null as CodingWorkbenchRuntimeSnapshot | null } },
    );
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
    rerender({ run: snapshot("chat-one") });
    await waitFor(() => expect(readsOf("chat-one")).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(result.current.pending).toBe(false));
    expect(result.current.detail?.task.id).toBe("chat-one");
  });

  it("does not restore a repository's task that was completed meanwhile", async () => {
    let done = false;
    read.mockImplementation((id: string) =>
      Promise.resolve(id === "chat-two" ? other : done ? completed : detail),
    );
    const { first, second } = switching();
    const { result, rerender } = renderHook(
      (props: typeof first) =>
        useCodingTaskSession({ ...props, active: false, selection: undefined }),
      { initialProps: first },
    );
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
    rerender(second);
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-two"));
    done = true;
    rerender({ ...first, snapshot: second.snapshot });
    await waitFor(() => expect(readsOf("chat-one")).toBe(2));
    await act(async () => Promise.resolve());
    expect(result.current.detail).toBeNull();
    expect(result.current.conversationId).toBeUndefined();
  });

  // Lab (#4491): the repository selector binds the repository's workspace only after the window's
  // root moved, so the first render back still has the other repository's workspace active.
  it("restores the task once the repository's workspace is active again", async () => {
    read.mockImplementation((id: string) => Promise.resolve(id === "chat-two" ? other : detail));
    const { first, second } = switching();
    const { result, rerender } = renderHook(
      (props: typeof first) =>
        useCodingTaskSession({ ...props, active: false, selection: undefined }),
      { initialProps: first },
    );
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
    rerender(second);
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-two"));
    rerender({ ...second, root: "/repo" });
    await act(async () => Promise.resolve());
    expect(result.current.detail).toBeNull();
    rerender({ ...first, snapshot: second.snapshot });
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
    expect(readsOf("chat-one")).toBe(2);
  });

  it("shows the remembered task when the followed run names a task no repository remembers", async () => {
    const third: CodingHistoryDetail = {
      ...other,
      task: { ...other.task, id: "chat-three", status: "completed", latestRunId: "run-three" },
    };
    read.mockImplementation((id: string) =>
      Promise.resolve(id === "chat-two" ? other : id === "chat-three" ? third : detail),
    );
    const { first, second } = switching();
    const { result, rerender } = renderHook(
      (props: typeof first) =>
        useCodingTaskSession({ ...props, active: false, selection: undefined }),
      { initialProps: first },
    );
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
    rerender(second);
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-two"));
    rerender({ ...first, snapshot: { ...snapshot("chat-three"), runId: "run-three" } });
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
    expect(result.current.conversationId).toBe("chat-one");
  });

  it("leaves the old task's draft when the remembered task was completed meanwhile", async () => {
    let done = false;
    read.mockImplementation((id: string) =>
      Promise.resolve(id === "chat-two" ? other : done ? completed : detail),
    );
    const onDraftReset = vi.fn();
    const { first, second } = switching();
    const { result, rerender } = renderHook(
      (props: typeof first) =>
        useCodingTaskSession({ ...props, active: false, selection: undefined, onDraftReset }),
      { initialProps: first },
    );
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
    rerender(second);
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-two"));
    done = true;
    onDraftReset.mockClear();
    rerender({ ...first, snapshot: second.snapshot });
    await waitFor(() => expect(readsOf("chat-one")).toBe(2));
    await waitFor(() => expect(result.current.draftHeld).toBe(false));
    expect(result.current.detail).toBeNull();
    expect(onDraftReset).toHaveBeenCalledOnce();
  });

  // Review of #4923: a read overtaken by a repository change counted as refused, and the draft of the
  // task it was about was thrown away.
  it("keeps the draft when the repository changes while its task is read again", async () => {
    let reread: Promise<CodingHistoryDetail> | undefined;
    read.mockImplementation((id: string) =>
      id === "chat-two" ? Promise.resolve(other) : (reread ?? Promise.resolve(detail)),
    );
    const onDraftReset = vi.fn();
    const { first, second } = switching();
    const { result, rerender } = renderHook(
      (props: typeof first) =>
        useCodingTaskSession({ ...props, active: false, selection: undefined, onDraftReset }),
      { initialProps: first },
    );
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
    rerender(second);
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-two"));
    const late = deferred<CodingHistoryDetail>();
    reread = late.promise;
    onDraftReset.mockClear();
    rerender({ ...first, snapshot: second.snapshot });
    await waitFor(() => expect(readsOf("chat-one")).toBe(2));
    rerender({ ...second, root: "/repo-c", workspace: workspaceOf("ws-three", "/repo-c") });
    await act(async () => late.resolve(detail));
    expect(onDraftReset).not.toHaveBeenCalled();
  });

  it("raises no error for a remembered task that is gone, on every switch back", async () => {
    let gone = false;
    read.mockImplementation((id: string) =>
      id === "chat-two"
        ? Promise.resolve(other)
        : gone
          ? Promise.reject(new Error("CODING_TASK_NOT_FOUND"))
          : Promise.resolve(detail),
    );
    const { first, second } = switching();
    const { result, rerender } = renderHook(
      (props: typeof first) =>
        useCodingTaskSession({ ...props, active: false, selection: undefined }),
      { initialProps: first },
    );
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
    rerender(second);
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-two"));
    gone = true;
    rerender({ ...first, snapshot: second.snapshot });
    await waitFor(() => expect(readsOf("chat-one")).toBe(2));
    await act(async () => Promise.resolve());
    expect(result.current.error).toBe(false);
    rerender(second);
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-two"));
    rerender({ ...first, snapshot: second.snapshot });
    await waitFor(() => expect(readsOf("chat-one")).toBe(3));
    await act(async () => Promise.resolve());
    expect(result.current.error).toBe(false);
    expect(result.current.detail).toBeNull();
  });

  it("leaves the displayed task once it is completed in Coding History", async () => {
    const { result } = renderHook(() =>
      useCodingTaskSession({
        snapshot: snapshot("chat-one"),
        active: false,
        root: "/repo",
        workspace: activeWorkspace(),
        selection: undefined,
      }),
    );
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
    act(() => {
      window.dispatchEvent(
        new CustomEvent("keiko:coding-history-changed", { detail: completed.task }),
      );
    });
    expect(result.current.detail).toBeNull();
    expect(result.current.conversationId).toBeUndefined();
  });

  it("shows a rename of a completed task opened from Coding History", async () => {
    read.mockResolvedValue(completed);
    const { result } = renderHook(() =>
      useCodingTaskSession({
        snapshot: null,
        active: false,
        root: "/repo",
        workspace: activeWorkspace(),
        selection: "chat-one",
      }),
    );
    await waitFor(() => expect(result.current.detail?.task.id).toBe("chat-one"));
    act(() => {
      window.dispatchEvent(
        new CustomEvent("keiko:coding-history-changed", {
          detail: { ...completed.task, title: "Renamed" },
        }),
      );
    });
    expect(result.current.detail?.task.title).toBe("Renamed");
  });
});
