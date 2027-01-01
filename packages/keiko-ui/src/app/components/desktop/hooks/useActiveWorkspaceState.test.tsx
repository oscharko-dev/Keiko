// Unit tests for the active-workspace binding state machine (Issue #446). Drives the reducer through
// refresh/switchTo/pause/error against a routed fetch stub and asserts the atomic settle behavior:
// the bound active root only changes once the post-mutation reload lands, and errors are surfaced
// without dropping the previous binding.

import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  type RenderHookResult,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceBinding, WorkspaceInstance } from "@oscharko-dev/keiko-contracts";
import { GIT_REPOSITORY_SUMMARY_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/git-repository-summary";
import { WORKBENCH_SLOT_HEADER } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { useActiveWorkspaceState } from "./useActiveWorkspaceState";
import {
  useWorkbenchExecutionLocation,
  type WorkbenchExecutionLocationState,
} from "../widgets/coding-workbench/useWorkbenchExecutionLocation";
import { CodingWorkbenchSetup } from "../widgets/coding-workbench/CodingWorkbenchSetup";
import { clearProjectRequestForTests } from "@/lib/api";
import { useCodingTaskSession } from "../widgets/coding-workbench/useCodingTaskSession";
import { resetClientDiagnosticWriter, setClientDiagnosticWriter } from "@/lib/client-diagnostics";
import { notifyCodingAppSessionEstablished } from "@/lib/coding-app-session-client";
import { CODING_HISTORY_CHANGED } from "@/lib/coding-history-events";

function instance(workspaceId: string, root: string): WorkspaceInstance {
  return {
    schemaVersion: "1",
    workspaceId,
    taskId: workspaceId,
    repositoryId: "repo",
    repositoryRoot: "/repo",
    baseBranch: "main",
    taskBranch: `keiko/${workspaceId}`,
    managedWorktreePath: root,
    gitdirIdentity: "g",
    lifecycleState: "active",
    health: "healthy",
    lock: null,
    createdAt: "t",
    updatedAt: "t",
    driftMarkers: [],
    recoveryHints: [],
    auditCorrelationId: workspaceId,
  };
}

function binding(workspaceId: string, root: string): WorkspaceBinding {
  return {
    schemaVersion: "1",
    workspaceId,
    taskId: workspaceId,
    activeRoot: root,
    boundSurfaces: ["editor", "files", "terminal", "git-delivery"],
    gitDeliveryRoot: root,
    editorProjectRoot: root,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface RouterState {
  active: { instance: WorkspaceInstance; binding: WorkspaceBinding; pointer: unknown } | null;
  instances: readonly WorkspaceInstance[];
  // The inventory read answers 503 while the binding read still succeeds.
  inventoryUnavailable?: boolean;
}

function useHeldCheckout(
  root: string,
  executionLocation: "local" | "worktree" = "local",
): {
  readonly workspace: ReturnType<typeof useActiveWorkspaceState>;
  readonly location: WorkbenchExecutionLocationState;
} {
  const workspace = useActiveWorkspaceState();
  const location = useWorkbenchExecutionLocation({
    root,
    branch: "main",
    location: executionLocation,
    folderMode: false,
    activeInstance: workspace.activeInstance,
    branchLoading: false,
    branchError: false,
    branchDenied: false,
    workspaceLoading: false,
    workspaceError: workspace.readFailed,
    workspaceHold: "retained-undo",
    runIsActive: false,
    refresh: workspace.refresh,
  });
  return { workspace, location };
}

type WorktreeBindWrite = "provision" | "verify" | "activate";

function parkedWorkbenchBinding(pauseAt: WorktreeBindWrite): {
  readonly entered: Promise<void>;
  readonly resume: (response?: Response) => void;
  readonly writes: readonly WorktreeBindWrite[];
  readonly activeReads: () => number;
} {
  const entered = deferred<void>();
  const resume = deferred<Response | undefined>();
  const writes: WorktreeBindWrite[] = [];
  const pending = { active: null, instances: [] };
  let activeReads = 0;
  clearProjectRequestForTests();
  const mutation = async (stage: WorktreeBindWrite, body: unknown): Promise<Response> => {
    writes.push(stage);
    if (stage === pauseAt) {
      entered.resolve(undefined);
      return (await resume.promise) ?? json(body);
    }
    return json(body);
  };
  vi.stubGlobal("fetch", (url: string, init?: RequestInit): Promise<Response> => {
    const method = requestMethod(init);
    const setup = responseForTestSetup(url);
    if (setup !== undefined) return Promise.resolve(setup);
    if (url === "/api/task-workspaces/active" && method === "GET") activeReads += 1;
    if (url === "/api/task-workspaces/active" && method === "DELETE")
      return Promise.resolve(json({ active: null }));
    const write = method === "POST" ? parkedWorkspaceWrite(url, mutation) : undefined;
    if (write !== undefined) return write;
    return workspaceReadResponse(pending, url, method) ?? Promise.resolve(json({}, 404));
  });
  return {
    entered: entered.promise,
    resume: (response): void => resume.resolve(response),
    writes,
    activeReads: () => activeReads,
  };
}

function parkedWorkspaceWrite(
  url: string,
  mutation: (stage: WorktreeBindWrite, body: unknown) => Promise<Response>,
): Promise<Response> | undefined {
  const proposed = instance("worktree-proposed", "/wt/worktree-proposed");
  if (url === "/api/task-workspaces")
    return mutation("provision", { instance: proposed, created: true });
  if (url === "/api/task-workspaces/reconciliation")
    return mutation("verify", {
      report: { entries: [{ workspaceId: proposed.workspaceId, status: "healthy" }] },
    });
  if (url === "/api/task-workspaces/active") return mutation("activate", {});
  return undefined;
}

function responseForTestSetup(url: string): Response | undefined {
  if (url === "/api/projects")
    return json({
      projects: ["/chosen", "/another"].map((path) => ({
        path,
        available: true,
        workspaceAvailable: true,
      })),
    });
  if (url.startsWith("/api/git/branches?"))
    return json({ available: true, branches: [{ name: "main", current: true }] });
  if (url.startsWith("/api/git/summary?"))
    return json({
      schemaVersion: GIT_REPOSITORY_SUMMARY_SCHEMA_VERSION,
      root: "/chosen",
      available: true,
      state: "available",
      branch: "main",
      detached: false,
      ahead: 0,
      behind: 0,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      conflictedCount: 0,
      clean: true,
      remotes: [],
      truncated: false,
    });
  return undefined;
}

function SlotBackedSetup({ root }: { readonly root: string }): ReactNode {
  const workspace = useActiveWorkspaceState();
  return (
    <CodingWorkbenchSetup
      selectedRoot={root}
      selectedBaseBranch="main"
      refreshWorkspace={workspace.refresh}
      runtimePosture="verified"
    />
  );
}

// Content-free reconciliation report for the routed active workspace (F-09b: every active binding
// is re-verified through this pass before any surface may claim it).
function reconciliationReport(
  state: RouterState,
  status: (workspaceId: string) => string,
): unknown {
  const active = state.active;
  return {
    report: {
      entries:
        active === null
          ? []
          : [
              {
                workspaceId: active.instance.workspaceId,
                status: status(active.instance.workspaceId),
              },
            ],
    },
  };
}

function healthyReport(state: RouterState): unknown {
  return reconciliationReport(state, () => "healthy");
}

// The reconciliation POSTs the hook issued — the observable proof that the verification pass
// actually ran for a binding, as opposed to the pointer being claimed as-is.
function reconciliationCount(fetchMock: ReturnType<typeof vi.fn>): number {
  return fetchMock.mock.calls.filter((call: readonly unknown[]) => {
    const method = (call[1] as RequestInit | undefined)?.method ?? "GET";
    return call[0] === "/api/task-workspaces/reconciliation" && method.toUpperCase() === "POST";
  }).length;
}

function requestMethod(init: RequestInit | undefined): string {
  return (init?.method ?? "GET").toUpperCase();
}

function workspaceReadResponse(
  state: RouterState,
  url: string,
  method: string,
  reconcileStatus: (workspaceId: string) => string = () => "healthy",
): Promise<Response> | undefined {
  if (url.startsWith("/api/task-workspaces/active") && method === "GET") {
    return Promise.resolve(json({ active: state.active }));
  }
  if (url === "/api/task-workspaces/reconciliation" && method === "POST") {
    return Promise.resolve(json(reconciliationReport(state, reconcileStatus)));
  }
  if (
    (url === "/api/task-workspaces" || url.startsWith("/api/task-workspaces?")) &&
    method === "GET"
  ) {
    if (state.inventoryUnavailable === true) {
      return Promise.resolve(json({ error: { code: "INTERNAL", message: "redacted" } }, 503));
    }
    return Promise.resolve(json({ instances: state.instances }));
  }
  return undefined;
}

function requestedWorkspaceId(init: RequestInit | undefined): string {
  return (JSON.parse(init?.body as string) as { workspaceId: string }).workspaceId;
}

function activateWorkspace(state: RouterState, workspaceId: string): WorkspaceInstance | undefined {
  const target = state.instances.find((item) => item.workspaceId === workspaceId);
  if (target === undefined) return undefined;
  state.active = {
    instance: target,
    binding: binding(workspaceId, target.managedWorktreePath),
    pointer: {},
  };
  return target;
}

// A stateful fetch router so a switch is observable through a subsequent getActive reload.
function installRouter(
  state: RouterState,
  reconcileStatus: (workspaceId: string) => string = () => "healthy",
): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    const method = requestMethod(init);
    const read = workspaceReadResponse(state, url, method, reconcileStatus);
    if (read !== undefined) return read;
    if (url === "/api/task-workspaces/active" && method === "POST") {
      const target = activateWorkspace(state, requestedWorkspaceId(init));
      return Promise.resolve(json({ instance: target, binding: state.active?.binding }));
    }
    if (url === "/api/task-workspaces/active" && method === "DELETE") {
      state.active = null;
      return Promise.resolve(json({ active: null }));
    }
    return Promise.resolve(json({}, 404));
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetClientDiagnosticWriter();
});

describe("useActiveWorkspaceState", () => {
  it("announces confirmations across Workbenches with only the changed task identity", async () => {
    const workspace = { active: null, instances: [] };
    vi.stubGlobal("fetch", (url: string, init?: RequestInit): Promise<Response> =>
      url === "/api/task-workspaces/local"
        ? Promise.resolve(json({ active: null }))
        : (workspaceReadResponse(workspace, url, requestMethod(init)) ??
          Promise.resolve(json({}, 404))),
    );
    const { result } = renderHook(() => ({
      first: useActiveWorkspaceState(0),
      second: useActiveWorkspaceState(1),
    }));
    const seen: unknown[] = [];
    const listener = new AbortController();
    window.addEventListener(
      CODING_HISTORY_CHANGED,
      (event) => {
        if (event instanceof CustomEvent) seen.push(event.detail);
      },
      { signal: listener.signal },
    );
    const input = { root: "/repo", taskId: "local-task" };
    try {
      await act(async () => {
        const applied = await result.current.first.confirmLocalTaskBranch?.({
          ...input,
          previousBranch: "first",
          branch: "second",
        });
        expect(applied).toBe(true);
      });
      await act(async () => {
        const applied = await result.current.second.confirmLocalTaskBranch?.({
          ...input,
          previousBranch: "second",
          branch: "third",
        });
        expect(applied).toBe(true);
      });
      expect(seen).toEqual([{ changedTaskId: input.taskId }, { changedTaskId: input.taskId }]);
    } finally {
      listener.abort();
    }
  });

  it("refresh loads the inventory and active binding", async () => {
    installRouter({ active: null, instances: [instance("ws-1", "/wt/1")] });
    const { result } = renderHook(() => useActiveWorkspaceState());
    await act(async (): Promise<void> => {
      await result.current.refresh();
    });
    expect(result.current.instances).toHaveLength(1);
    expect(result.current.activeRoot).toBeNull();
    expect(result.current.loading).toBe(false);
  });

  // An inventory the server could not list is a diagnostic, never a silent empty panel: the
  // binding read stands, the list is empty, and the log names the failure (AGENTS.md §8).
  // A server restart and a re-pairing in the same tab (no page load) can leave the global pointer
  // on another workspace than the one this hook cached. A cached instance that still names the
  // displayed repository would then pass as ready while the server starts the run elsewhere, so
  // every new session re-reads the pointer like every other session-bound read (F65).
  it("re-reads the active binding when a new app session is established", async () => {
    const first = instance("ws-1", "/wt/1");
    const second = { ...instance("ws-2", "/wt/2"), repositoryRoot: "/other-repo" };
    const router = {
      active: { instance: first, binding: binding("ws-1", "/wt/1"), pointer: {} },
      instances: [first, second],
    };
    installRouter(router);
    const { result } = renderHook(() => useActiveWorkspaceState());
    await act(async (): Promise<void> => {
      await result.current.refresh();
    });
    expect(result.current.activeInstance?.workspaceId).toBe("ws-1");

    router.active = { instance: second, binding: binding("ws-2", "/wt/2"), pointer: {} };
    act(() => {
      notifyCodingAppSessionEstablished();
    });

    await waitFor(() => {
      expect(result.current.activeInstance?.workspaceId).toBe("ws-2");
    });
    expect(result.current.activeInstance?.repositoryRoot).toBe("/other-repo");
  });

  it("reports a failed inventory read as a diagnostic and keeps the active binding", async () => {
    const diagnostics: string[] = [];
    setClientDiagnosticWriter((message) => diagnostics.push(message));
    const bound = instance("ws-1", "/wt/1");
    installRouter({
      active: { instance: bound, binding: binding("ws-1", "/wt/1"), pointer: {} },
      instances: [bound],
      inventoryUnavailable: true,
    });
    const { result } = renderHook(() => useActiveWorkspaceState());

    await act(async () => {
      await result.current.refresh();
    });

    expect(result.current.activeRoot).toBe("/wt/1");
    expect(result.current.instances).toEqual([]);
    expect(result.current.error).toBeNull();
    // The console diagnostic is not the whole obligation: the surface has to be able to tell a
    // failed listing apart from a repository with no managed workspaces, or it renders "No managed
    // task workspaces yet." under a bound workspace (#3381 review).
    expect(result.current.inventoryUnavailable).toBe(true);
    expect(
      diagnostics.some((line) => line.includes("task workspace inventory refresh failed")),
    ).toBe(true);
  });

  it("clears the inventory-unavailable flag once a later listing succeeds", async () => {
    const bound = instance("ws-1", "/wt/1");
    const state: RouterState = {
      active: { instance: bound, binding: binding("ws-1", "/wt/1"), pointer: {} },
      instances: [bound],
      inventoryUnavailable: true,
    };
    installRouter(state);
    const { result } = renderHook(() => useActiveWorkspaceState());
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.inventoryUnavailable).toBe(true);

    state.inventoryUnavailable = false;
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.inventoryUnavailable).toBe(false);
    expect(result.current.instances.map((item) => item.workspaceId)).toEqual(["ws-1"]);
  });

  // The inventory is every managed workspace: the pointer is global, a switch may target any
  // repository, and a workspace paused in one repository must stay resumable from this panel
  // whatever folder is selected (observed live, 2026-09-03: the folder-scoped list said "no
  // managed task workspaces yet" under a bound workspace after a reload, and hid a paused one).
  it("lists every managed workspace regardless of the selected folder", async () => {
    const bound = { ...instance("ws-1", "/wt/1"), repositoryRoot: "/repo-bound" };
    const elsewhere = { ...instance("ws-2", "/wt/2"), repositoryRoot: "/repo-other" };
    const state: RouterState = {
      active: { instance: bound, binding: binding("ws-1", "/wt/1"), pointer: {} },
      instances: [bound, elsewhere],
    };
    const fetchMock = installRouter(state);
    const { result } = renderHook(() => useActiveWorkspaceState());

    await act(async () => {
      await result.current.refresh();
    });

    const listCalls = fetchMock.mock.calls
      .filter((call: readonly unknown[]) => requestMethod(call[1] as RequestInit) === "GET")
      .map((call: readonly unknown[]) => call[0] as string)
      .filter((url) => url === "/api/task-workspaces" || url.startsWith("/api/task-workspaces?"));
    expect(listCalls).toEqual(["/api/task-workspaces"]);
    expect(result.current.instances.map((item) => item.workspaceId)).toEqual(["ws-1", "ws-2"]);
  });

  it("keeps every workspace listed after the binding is released", async () => {
    const bound = { ...instance("ws-1", "/wt/1"), repositoryRoot: "/repo-bound" };
    const state: RouterState = {
      active: { instance: bound, binding: binding("ws-1", "/wt/1"), pointer: {} },
      instances: [bound],
    };
    installRouter(state);
    const { result } = renderHook(() => useActiveWorkspaceState());
    await act(async () => {
      await result.current.refresh();
    });

    await act(async () => {
      await result.current.clearActive();
    });

    expect(result.current.activeInstance).toBeNull();
    expect(result.current.instances).toHaveLength(1);
  });

  it("switchTo binds the active root atomically after the reload settles", async () => {
    installRouter({
      active: null,
      instances: [instance("ws-1", "/wt/1"), instance("ws-2", "/wt/2")],
    });
    const { result } = renderHook(() => useActiveWorkspaceState());
    await act(async (): Promise<void> => {
      await result.current.refresh();
    });
    await act(async (): Promise<void> => {
      await result.current.switchTo("ws-2");
    });
    expect(result.current.activeRoot).toBe("/wt/2");
    expect(result.current.activeInstance?.workspaceId).toBe("ws-2");
    expect(result.current.switching).toBe(false);
  });

  // #4931: a click that names no place is no choice of the person's own folder.
  it.each([
    ["asks where to work and leaves the old workspace", "PLACE_CHOICE_REQUIRED", true, 1, null],
    ["reports the refusal to a caller that cannot ask", "PLACE_CHOICE_REQUIRED", false, 0, "/wt/1"],
    ["asks nothing after any other refusal", "RUN_ACTIVE", true, 0, "/wt/1"],
  ])("%s", async (_what, code, asks, opened, root) => {
    const first = instance("ws-1", "/wt/1");
    const state: RouterState = {
      active: { instance: first, binding: binding("ws-1", "/wt/1"), pointer: {} },
      instances: [first],
    };
    const sent: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        const method = requestMethod(init);
        if (url.startsWith("/api/task-workspaces/active") && method === "POST") {
          sent.push(JSON.parse(String(init?.body)));
          return Promise.resolve(json({ error: { code, message: "redacted" } }, 409));
        }
        if (url.startsWith("/api/task-workspaces/active") && method === "DELETE") {
          state.active = null;
          return Promise.resolve(json({ active: null }));
        }
        return workspaceReadResponse(state, url, method) ?? Promise.resolve(json({}, 404));
      }),
    );
    const { result } = renderHook(() => useActiveWorkspaceState());
    await act(async () => {
      await result.current.refresh();
    });
    const onPlaceOpen = vi.fn();
    let switched = true;
    await act(async () => {
      switched = await result.current.switchTo("local:1", asks ? onPlaceOpen : undefined);
    });
    expect(switched).toBe(false);
    expect(onPlaceOpen).toHaveBeenCalledTimes(opened);
    expect(result.current.activeRoot).toBe(root);
    expect(result.current.errorCode).toBe(opened === 1 ? null : code);
    expect(sent).toEqual([
      {
        workspaceId: "local:1",
        requestedBy: "studio-operator",
        ...(asks ? { preserveCheckout: true } : {}),
      },
    ]);
  });

  // Two refreshes issued back to back: the first is superseded before it lists the inventory, so
  // it performs no inventory request at all and reports `false`; only the newer one settles the
  // state. (Before the inventory went global this pin raced two root-scoped list responses; the
  // early exit now makes the stale response impossible instead of merely ignored.)
  it("drops a superseded refresh before it lists the inventory and settles the newer one", async () => {
    let listCalls = 0;
    const state: RouterState = { active: null, instances: [instance("ws-b", "/wt/b")] };
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      const method = requestMethod(init);
      if (url === "/api/task-workspaces" && method === "GET") listCalls += 1;
      const read = workspaceReadResponse(state, url, method);
      if (read !== undefined) return read;
      return Promise.resolve(json({}, 404));
    });
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useActiveWorkspaceState());

    let first!: Promise<boolean>;
    let second!: Promise<boolean>;
    act(() => {
      first = result.current.refresh();
    });
    act(() => {
      second = result.current.refresh();
    });

    await act(async (): Promise<void> => {
      expect(await second).toBe(true);
      expect(await first).toBe(false);
    });
    expect(listCalls).toBe(1);
    expect(result.current.instances.map((item) => item.workspaceId)).toEqual(["ws-b"]);
  });

  // The SECOND supersession guard, after the inventory GET resolves — the one the early exit above
  // cannot reach because the inventory request has already been issued. Refresh A passes the active
  // read and issues its listing; a newer refresh settles; A's listing lands late. Without the guard
  // A dispatches `settle` with its own pre-supersession view and flips every bound surface back.
  // Restored after the #3381 review found that replacing the base pin ("ignores a stale refresh
  // response after a newer root has settled") with the early-exit case left the guard deletable
  // with this file fully green (AGENTS.md §7: a pin may be relocated or strengthened, never
  // relaxed).
  it("ignores a late inventory response after a newer refresh has settled", async () => {
    const listResponses: { resolve: (value: Response) => void }[] = [];
    const state: RouterState = { active: null, instances: [] };
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      const method = requestMethod(init);
      if (url === "/api/task-workspaces" && method === "GET") {
        const pending = deferred<Response>();
        listResponses.push({ resolve: pending.resolve });
        return pending.promise;
      }
      const read = workspaceReadResponse(state, url, method);
      if (read !== undefined) return read;
      return Promise.resolve(json({}, 404));
    });
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useActiveWorkspaceState());

    let first!: Promise<boolean>;
    act(() => {
      first = result.current.refresh();
    });
    // Refresh A is parked on its own inventory request, PAST the post-`readActive` early exit.
    await waitFor(() => {
      expect(listResponses).toHaveLength(1);
    });

    let second!: Promise<boolean>;
    act(() => {
      second = result.current.refresh();
    });
    await waitFor(() => {
      expect(listResponses).toHaveLength(2);
    });

    await act(async (): Promise<void> => {
      listResponses[1]?.resolve(json({ instances: [instance("ws-b", "/wt/b")] }));
      expect(await second).toBe(true);
    });
    expect(result.current.instances.map((item) => item.workspaceId)).toEqual(["ws-b"]);

    await act(async (): Promise<void> => {
      listResponses[0]?.resolve(json({ instances: [instance("ws-a", "/wt/a")] }));
      expect(await first).toBe(false);
    });
    expect(result.current.instances.map((item) => item.workspaceId)).toEqual(["ws-b"]);
  });

  // A mutation the server APPLIED and a newer mutation then superseded is not a refusal. Collapsing
  // the two into one `false` made the folder switcher report an override clear as unreleasable —
  // and abort the folder change — for a clear the server had performed (#3381 review). `false` is
  // reserved for a refused wire call ("surfaces an error and preserves the previous binding on
  // failure" below pins that side).
  it("reports a superseded but applied mutation as applied, not refused", async () => {
    const firstDelete = deferred<Response>();
    const target = instance("ws-1", "/wt/1");
    const state: RouterState = {
      active: { instance: target, binding: binding("ws-1", "/wt/1"), pointer: {} },
      instances: [target],
    };
    let deletes = 0;
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      const method = requestMethod(init);
      if (url === "/api/task-workspaces/active" && method === "DELETE") {
        deletes += 1;
        state.active = null;
        if (deletes === 1) return firstDelete.promise;
        return Promise.resolve(json({ active: null }));
      }
      const read = workspaceReadResponse(state, url, method);
      if (read !== undefined) return read;
      return Promise.resolve(json({}, 404));
    });
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useActiveWorkspaceState());

    let first!: Promise<boolean>;
    let second!: Promise<boolean>;
    act(() => {
      first = result.current.clearActive();
    });
    act(() => {
      second = result.current.clearActive();
    });

    await act(async (): Promise<void> => {
      expect(await second).toBe(true);
    });
    await act(async (): Promise<void> => {
      firstDelete.resolve(json({ active: null }));
      expect(await first).toBe(true);
    });
    expect(result.current.activeInstance).toBeNull();
    expect(result.current.error).toBeNull();
  });

  // Preserve the server-truth invariant from #3381 and strengthen it: a rapid history
  // selection must apply both mutations in click order, so B remains selected after A settles.
  it("converges on server truth after every applied switch of a burst has settled", async () => {
    const postWs1 = deferred<Response>();
    const postWs2 = deferred<Response>();
    const state: RouterState = {
      active: null,
      instances: [instance("ws-1", "/wt/1"), instance("ws-2", "/wt/2")],
    };
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      const method = requestMethod(init);
      const read = workspaceReadResponse(state, url, method);
      if (read !== undefined) return read;
      if (url === "/api/task-workspaces/active" && method === "POST") {
        const workspaceId = requestedWorkspaceId(init);
        const target = state.instances.find((item) => item.workspaceId === workspaceId);
        const response = workspaceId === "ws-1" ? postWs1 : postWs2;
        return response.promise.then(() => {
          activateWorkspace(state, workspaceId);
          return json({ instance: target, binding: state.active?.binding });
        });
      }
      return Promise.resolve(json({}, 404));
    });
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useActiveWorkspaceState());
    await act(async (): Promise<void> => {
      await result.current.refresh();
    });

    let first!: Promise<boolean>;
    let second!: Promise<boolean>;
    act(() => {
      first = result.current.switchTo("ws-1");
    });
    act(() => {
      second = result.current.switchTo("ws-2");
    });

    // Even if B could answer first, its mutation must wait for A to settle. This keeps
    // the latest selection authoritative without ever hiding the server's applied state.
    await act(async (): Promise<void> => {
      postWs2.resolve(json({}));
      await Promise.resolve();
    });
    expect(
      fetchMock.mock.calls.filter(
        ([url, init]) => url === "/api/task-workspaces/active" && requestMethod(init) === "POST",
      ),
    ).toHaveLength(1);
    await act(async (): Promise<void> => {
      postWs1.resolve(json({}));
      await Promise.all([first, second]);
    });
    expect(state.active?.instance.workspaceId).toBe("ws-2");
    expect(result.current.activeRoot).toBe(state.active?.binding.activeRoot);
    expect(result.current.activeInstance?.workspaceId).toBe(state.active?.instance.workspaceId);
    expect(result.current.activeRoot).toBe("/wt/2");
    expect(result.current.switching).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it("keeps history B and the actual workspace pointer aligned after a slow A activation", async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    const applied: string[] = [];
    const requested: string[] = [];
    const state: RouterState = {
      active: null,
      instances: [instance("ws-1", "/wt/1"), instance("ws-2", "/wt/2")],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        const method = requestMethod(init);
        const read = workspaceReadResponse(state, url, method);
        if (read !== undefined) return read;
        if (url.startsWith("/api/coding-workbench/history/")) {
          const id = url.endsWith("chat-A") ? "1" : "2";
          return Promise.resolve(
            json({
              task: {
                id: `chat-${id === "1" ? "A" : "B"}`,
                title: "Task",
                projectPath: "/repo",
                modelId: "coding",
                branch: `keiko/ws-${id}`,
                workspaceId: `ws-${id}`,
                taskId: `ws-${id}`,
                status: "active",
                createdAt: 1,
                updatedAt: 1,
              },
              messages: [],
              truncated: false,
            }),
          );
        }
        if (url === "/api/task-workspaces/active" && method === "POST") {
          const id = requestedWorkspaceId(init);
          requested.push(id);
          return (id === "ws-1" ? first : second).promise.then(() => {
            activateWorkspace(state, id);
            applied.push(id);
            return json({ instance: state.active?.instance, binding: state.active?.binding });
          });
        }
        return Promise.resolve(json({}, 404));
      }),
    );
    const { result, rerender } = renderHook(
      ({ selection }: { selection: string | undefined }) => {
        const workspace = useActiveWorkspaceState();
        const session = useCodingTaskSession({
          snapshot: null,
          active: false,
          root: "/repo",
          workspace,
          selection,
        });
        return { workspace, session };
      },
      { initialProps: { selection: undefined as string | undefined } },
    );
    await act(() => result.current.workspace.refresh());
    rerender({ selection: "chat-A" });
    await waitFor(() => expect(requested).toEqual(["ws-1"]));
    rerender({ selection: "chat-B" });
    await act(async () => {
      second.resolve(json({}));
      await Promise.resolve();
    });
    expect(requested).toEqual(["ws-1"]);
    await act(async () => {
      first.resolve(json({}));
    });
    await waitFor(() => expect(result.current.session.detail?.task.id).toBe("chat-B"));
    expect(applied).toEqual(["ws-1", "ws-2"]);
    expect(state.active?.instance.workspaceId).toBe("ws-2");
    expect(result.current.workspace.activeRoot).toBe(state.active?.binding.activeRoot);
    expect(result.current.session.detail?.task.workspaceId).toBe(
      state.active?.instance.workspaceId,
    );
  });

  // The authoritative re-read of an applied-but-superseded mutation must not swallow the refusal
  // of the newer one that superseded it: the operator would be left with the reconciled binding
  // and no sign that their last action was refused (AGENTS.md §7, no silent failures).
  it("keeps a refused newer mutation's error while converging on the applied older one", async () => {
    const post = deferred<Response>();
    const target = instance("ws-1", "/wt/1");
    const state: RouterState = { active: null, instances: [target] };
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      const method = requestMethod(init);
      const read = workspaceReadResponse(state, url, method);
      if (read !== undefined) return read;
      if (url === "/api/task-workspaces/active" && method === "POST") {
        return post.promise.then(() => {
          activateWorkspace(state, target.workspaceId);
          return json({ instance: target, binding: state.active?.binding });
        });
      }
      if (url === "/api/task-workspaces/ws-1/pause" && method === "POST") {
        return Promise.resolve(
          json({ error: { code: "LOCK_CONTENTION", message: "locked" } }, 409),
        );
      }
      return Promise.resolve(json({}, 404));
    });
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useActiveWorkspaceState());
    await act(async (): Promise<void> => {
      await result.current.refresh();
    });

    let applied!: Promise<boolean>;
    act(() => {
      applied = result.current.switchTo("ws-1");
    });
    await act(async (): Promise<void> => {
      expect(await result.current.pause("ws-1")).toBe(false);
    });
    expect(result.current.error).toBe("locked");

    await act(async (): Promise<void> => {
      post.resolve(json({}));
      expect(await applied).toBe(true);
    });
    expect(result.current.activeRoot).toBe(state.active?.binding.activeRoot);
    expect(result.current.activeRoot).toBe("/wt/1");
    expect(result.current.error).toBe("locked");
  });

  it("reloads server truth after a concurrent refresh settles during a mutation", async () => {
    const post = deferred<Response>();
    const target = instance("ws-1", "/wt/1");
    const state: RouterState = { active: null, instances: [target] };
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      const method = requestMethod(init);
      const read = workspaceReadResponse(state, url, method);
      if (read !== undefined) return read;
      if (url === "/api/task-workspaces/active" && method === "POST") {
        return post.promise.then(() => {
          activateWorkspace(state, target.workspaceId);
          return json({
            instance: target,
            binding: binding(target.workspaceId, target.managedWorktreePath),
          });
        });
      }
      return Promise.resolve(json({}, 404));
    });
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useActiveWorkspaceState());
    await act(async (): Promise<void> => {
      await result.current.refresh();
    });

    let mutation!: Promise<boolean>;
    act(() => {
      mutation = result.current.switchTo("ws-1");
    });
    await act(async (): Promise<void> => {
      expect(await result.current.refresh()).toBe(true);
    });
    expect(result.current.activeRoot).toBeNull();

    await act(async (): Promise<void> => {
      post.resolve(json({}));
      await mutation;
    });
    expect(result.current.activeRoot).toBe("/wt/1");
    expect(result.current.switching).toBe(false);
  });

  it("clearActive returns to unbound mode", async () => {
    installRouter({ active: null, instances: [instance("ws-1", "/wt/1")] });
    const { result } = renderHook(() => useActiveWorkspaceState());
    await act(async (): Promise<void> => {
      await result.current.refresh();
      await result.current.switchTo("ws-1");
    });
    expect(result.current.activeRoot).toBe("/wt/1");
    await act(async (): Promise<void> => {
      await result.current.clearActive();
    });
    expect(result.current.activeRoot).toBeNull();
  });

  it("surfaces an error and preserves the previous binding on failure", async () => {
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.startsWith("/api/task-workspaces/active") && method === "GET") {
        return Promise.resolve(json({ active: null }));
      }
      if (url.startsWith("/api/task-workspaces?")) {
        return Promise.resolve(json({ instances: [] }));
      }
      return Promise.resolve(json({ error: { code: "LOCK_CONTENTION", message: "locked" } }, 409));
    });
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useActiveWorkspaceState());
    await act(async (): Promise<void> => {
      await result.current.refresh();
    });
    await act(async (): Promise<void> => {
      await result.current.pause("ws-1");
    });
    await waitFor(() => {
      expect(result.current.error).toBe("locked");
    });
    expect(result.current.switching).toBe(false);
  });

  // #4667: the server refuses a workspace change during a Coding run with English text; its closed
  // code travels beside it, so the surface showing the refusal can say it in the person's language.
  // The refusal's code travels with it; the surface that shows it localizes it from that code
  // (TaskWorkspaceManager.test.tsx), so the hook keeps the server's message as it came.
  it("keeps a run-active refusal's code beside the server's message", async () => {
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.startsWith("/api/task-workspaces/active") && method === "GET") {
        return Promise.resolve(json({ active: null }));
      }
      if (url.startsWith("/api/task-workspaces?")) {
        return Promise.resolve(json({ instances: [] }));
      }
      return Promise.resolve(
        json({ error: { code: "RUN_ACTIVE", message: "A coding run is still active." } }, 409),
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useActiveWorkspaceState());
    await act(async (): Promise<void> => {
      await result.current.refresh();
    });
    await act(async (): Promise<void> => {
      await result.current.pause("ws-1");
    });
    await waitFor(() => {
      expect(result.current.errorCode).toBe("RUN_ACTIVE");
    });
    expect(result.current.error).toBe("A coding run is still active.");
    expect(result.current.readFailed).toBe(false);
  });

  // #4666: a refused Clear active during a Coding run said nothing about the binding, yet every
  // Workbench surface read the refusal as an unreadable binding: "The selected checkout could not
  // be opened" and "Workspace refresh failed" while the run went on in a healthy checkout.
  it("keeps the binding confirmed when a mutation is refused, and unconfirmed only after a failed read", async () => {
    const state: RouterState = {
      active: {
        instance: instance("ws-1", "/wt/1"),
        binding: binding("ws-1", "/wt/1"),
        pointer: {},
      },
      instances: [instance("ws-1", "/wt/1")],
    };
    let activeReadFails = false;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        const method = requestMethod(init);
        if (url === "/api/task-workspaces/active" && method === "DELETE") {
          return Promise.resolve(
            json({ error: { code: "RUN_ACTIVE", message: "A coding run is still active." } }, 409),
          );
        }
        if (activeReadFails && url.startsWith("/api/task-workspaces/active")) {
          return Promise.resolve(json({ error: { code: "INTERNAL", message: "redacted" } }, 503));
        }
        return workspaceReadResponse(state, url, method) ?? Promise.resolve(json({}, 404));
      }),
    );
    const { result } = renderHook(() => useActiveWorkspaceState());
    await act(async (): Promise<void> => {
      await result.current.refresh();
    });
    expect(result.current.activeRoot).toBe("/wt/1");
    expect(result.current.readFailed).toBe(false);

    let cleared = true;
    await act(async (): Promise<void> => {
      cleared = await result.current.clearActive();
    });

    expect(cleared).toBe(false);
    expect(result.current.errorCode).toBe("RUN_ACTIVE");
    expect(result.current.readFailed).toBe(false);
    expect(result.current.activeRoot).toBe("/wt/1");

    activeReadFails = true;
    await act(async (): Promise<void> => {
      await result.current.refresh();
    });
    expect(result.current.readFailed).toBe(true);

    activeReadFails = false;
    await act(async (): Promise<void> => {
      await result.current.refresh();
    });
    expect(result.current.readFailed).toBe(false);
    expect(result.current.error).toBeNull();
    expect(result.current.errorCode).toBeNull();
  });

  // #4667: an activation whose response is lost may already have moved the pointer. Its failure is
  // no proof that nothing changed, so the binding is read again instead of the old one standing.
  it("reads the binding again when a mutation's outcome is uncertain", async () => {
    const state: RouterState = {
      active: {
        instance: instance("ws-1", "/wt/1"),
        binding: binding("ws-1", "/wt/1"),
        pointer: {},
      },
      instances: [instance("ws-1", "/wt/1"), instance("ws-2", "/wt/2")],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        const method = requestMethod(init);
        if (url === "/api/task-workspaces/active" && method === "POST") {
          activateWorkspace(state, requestedWorkspaceId(init));
          return Promise.reject(new TypeError("Failed to fetch"));
        }
        return workspaceReadResponse(state, url, method) ?? Promise.resolve(json({}, 404));
      }),
    );
    const { result } = renderHook(() => useActiveWorkspaceState());
    await act(async (): Promise<void> => {
      await result.current.refresh();
    });
    expect(result.current.activeRoot).toBe("/wt/1");

    let switched = true;
    await act(async (): Promise<void> => {
      switched = await result.current.switchTo("ws-2");
    });

    expect(switched).toBe(false);
    expect(result.current.error).not.toBeNull();
    // The surface ends on the server's binding, confirmed by the read, not on the one it showed.
    expect(result.current.activeRoot).toBe("/wt/2");
    expect(result.current.readFailed).toBe(false);
    expect(result.current.switching).toBe(false);
  });

  it("marks the binding unconfirmed when the read after an uncertain mutation fails too", async () => {
    const state: RouterState = {
      active: {
        instance: instance("ws-1", "/wt/1"),
        binding: binding("ws-1", "/wt/1"),
        pointer: {},
      },
      instances: [instance("ws-1", "/wt/1"), instance("ws-2", "/wt/2")],
    };
    let readsFail = false;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        const method = requestMethod(init);
        if (url === "/api/task-workspaces/active" && method === "POST") {
          readsFail = true;
          return Promise.resolve(json({ error: { code: "INTERNAL", message: "redacted" } }, 500));
        }
        if (readsFail && url.startsWith("/api/task-workspaces/active")) {
          return Promise.resolve(json({ error: { code: "INTERNAL", message: "redacted" } }, 503));
        }
        return workspaceReadResponse(state, url, method) ?? Promise.resolve(json({}, 404));
      }),
    );
    const { result } = renderHook(() => useActiveWorkspaceState());
    await act(async (): Promise<void> => {
      await result.current.refresh();
    });

    await act(async (): Promise<void> => {
      await result.current.switchTo("ws-2");
    });

    expect(result.current.readFailed).toBe(true);
    expect(result.current.error).not.toBeNull();
  });

  describe("repair", () => {
    // `applied` is mutated by the second half of the test below to flip the same route from a
    // completed repair to an operator-required refusal, on the same bound workspace.
    it("posts the approved strategy and reloads on success, then preserves the binding on an operator-required refusal", async () => {
      const target = instance("ws-1", "/wt/1");
      const state: RouterState = {
        active: { instance: target, binding: binding("ws-1", "/wt/1"), pointer: {} },
        instances: [target],
      };
      let applied = true;
      const fetchMock = vi.fn((url: string, init?: RequestInit) => {
        const method = requestMethod(init);
        const read = workspaceReadResponse(state, url, method);
        if (read !== undefined) return read;
        if (url === "/api/task-workspaces/ws-1/repair" && method === "POST") {
          return Promise.resolve(
            json({
              instance: state.active?.instance,
              binding: state.active?.binding,
              strategy: "reconcile-pointer",
              applied,
              outcome: applied ? "repaired" : "operator-required",
              status: applied ? "healthy" : "stale-pointer",
              driftMarkers: applied ? [] : ["identity-schema-retired"],
              operatorActionRequired: !applied,
            }),
          );
        }
        return Promise.resolve(json({}, 404));
      });
      vi.stubGlobal("fetch", fetchMock);
      const activeGetCount = (): number =>
        fetchMock.mock.calls.filter(
          (call: readonly unknown[]) =>
            call[0] === "/api/task-workspaces/active" &&
            requestMethod(call[1] as RequestInit | undefined) === "GET",
        ).length;

      const { result } = renderHook(() => useActiveWorkspaceState());
      await act(async (): Promise<void> => {
        await result.current.refresh();
      });
      expect(result.current.activeRoot).toBe("/wt/1");
      const activeGetsBeforeRepair = activeGetCount();

      await act(async (): Promise<void> => {
        await result.current.repair("ws-1", "reconcile-pointer");
      });
      const repairCalls = fetchMock.mock.calls.filter(
        (call: readonly unknown[]) => call[0] === "/api/task-workspaces/ws-1/repair",
      );
      expect(repairCalls).toHaveLength(1);
      const body = JSON.parse((repairCalls[0]?.[1] as RequestInit).body as string) as {
        readonly strategy: string;
        readonly operatorApproved: boolean;
      };
      expect(body.strategy).toBe("reconcile-pointer");
      expect(body.operatorApproved).toBe(true);
      expect(result.current.error).toBeNull();
      expect(result.current.activeRoot).toBe("/wt/1");
      // "then reloads": the post-mutation reload re-reads the active binding, so the GET count
      // strictly increases beyond the repair POST itself.
      expect(activeGetCount()).toBeGreaterThan(activeGetsBeforeRepair);

      applied = false;
      await act(async (): Promise<void> => {
        await result.current.repair("ws-1", "reconcile-pointer");
      });
      expect(result.current.error).toBe(
        "This recovery needs an operator first. Inspect the managed worktree, then retry the repair.",
      );
      expect(result.current.activeRoot).toBe("/wt/1");
      expect(result.current.activeInstance?.workspaceId).toBe("ws-1");
    });
  });

  // Release-audit F-09b: a persisted active pointer restored after a page reload is not runtime
  // start authority by itself — the server can still fail a coding-run start with
  // authority-resolution-failed. The restore path must re-verify (and thereby re-stamp) the
  // binding through the shared reconciliation pass before any surface claims it.
  describe("restore re-verification (F-09b)", (): void => {
    function boundState(): RouterState {
      const target = instance("ws-1", "/wt/1");
      return {
        active: { instance: target, binding: binding("ws-1", "/wt/1"), pointer: {} },
        instances: [target],
      };
    }

    it("re-verifies a restored active binding through the reconciliation pass before claiming it", async (): Promise<void> => {
      const fetchMock = installRouter(boundState());
      const { result } = renderHook(() => useActiveWorkspaceState());
      await act(async (): Promise<void> => {
        await result.current.refresh();
      });
      expect(reconciliationCount(fetchMock)).toBeGreaterThanOrEqual(1);
      expect(result.current.activeRoot).toBe("/wt/1");
      expect(result.current.error).toBeNull();
    });

    it("does not re-run the reconciliation pass on later reloads of the same workspace", async (): Promise<void> => {
      const fetchMock = installRouter(boundState());
      const { result } = renderHook(() => useActiveWorkspaceState());
      await act(async (): Promise<void> => {
        await result.current.refresh();
      });
      await act(async (): Promise<void> => {
        await result.current.refresh();
      });
      // Verification is scoped to the ACTIVE WORKSPACE IDENTITY, not to a reload: repeated
      // refreshes of an already-verified binding must read state without the heavy
      // git/filesystem pass (#2841).
      expect(reconciliationCount(fetchMock)).toBe(1);
      expect(result.current.error).toBeNull();
    });

    it("does not restore a superseded proof after a newer run-owned refresh", async (): Promise<void> => {
      const state = boundState();
      const healthy = state.active;
      if (healthy === null) throw new TypeError("Expected a bound workspace");
      let status = "healthy";
      const writer = vi.fn();
      setClientDiagnosticWriter(writer);
      const fetchMock = installRouter(state, () => status);
      const { result } = renderHook(() => useActiveWorkspaceState());
      await act(async () => {
        await result.current.refresh();
      });
      expect(reconciliationCount(fetchMock)).toBe(1);

      const entered = deferred<undefined>();
      const oldResponse = deferred<Response>();
      fetchMock.mockImplementationOnce((url: string) => {
        expect(url).toBe("/api/task-workspaces/active");
        entered.resolve(undefined);
        return oldResponse.promise;
      });
      let oldRefresh!: Promise<boolean>;
      act(() => {
        oldRefresh = result.current.refresh();
      });
      await entered.promise;

      status = "run-owned";
      state.active = { ...healthy, instance: { ...healthy.instance, health: "drifted" } };
      await act(async () => {
        expect(await result.current.refresh()).toBe(true);
        oldResponse.resolve(json({ active: healthy }));
        expect(await oldRefresh).toBe(false);
      });
      expect(result.current.activeInstance?.health).toBe("drifted");
      expect(reconciliationCount(fetchMock)).toBe(2);
      expect(writer).toHaveBeenCalledWith("Superseded active workspace verification discarded.", {
        correlationId: expect.any(String),
      });
      expect(JSON.stringify(writer.mock.calls)).not.toContain("/wt/1");

      status = "healthy";
      state.active = healthy;
      await act(async () => {
        expect(await result.current.refresh()).toBe(true);
      });
      expect(reconciliationCount(fetchMock)).toBe(3);
      expect(result.current.activeInstance?.health).toBe("healthy");
    });

    it("does not make a verification reusable while its inventory is still loading", async (): Promise<void> => {
      const state = boundState();
      const entered = deferred<undefined>();
      const oldInventory = deferred<Response>();
      let parked = false;
      const fetchMock = vi.fn((url: string, init?: RequestInit): Promise<Response> => {
        const method = requestMethod(init);
        if (!parked && url === "/api/task-workspaces" && method === "GET") {
          parked = true;
          entered.resolve(undefined);
          return oldInventory.promise;
        }
        return workspaceReadResponse(state, url, method) ?? Promise.resolve(json({}, 404));
      });
      vi.stubGlobal("fetch", fetchMock);
      const { result } = renderHook(() => useActiveWorkspaceState());

      let oldRefresh!: Promise<boolean>;
      act(() => {
        oldRefresh = result.current.refresh();
      });
      await entered.promise;
      expect(reconciliationCount(fetchMock)).toBe(1);

      await act(async () => {
        expect(await result.current.refresh()).toBe(true);
        oldInventory.resolve(json({ instances: state.instances }));
        expect(await oldRefresh).toBe(false);
      });
      expect(reconciliationCount(fetchMock)).toBe(2);
      expect(result.current.activeRoot).toBe("/wt/1");
    });

    it("shows a read-only binding and verifies it again when the hold is released", async () => {
      const state = boundState();
      let held = true;
      const fetchMock = vi.fn((url: string, init?: RequestInit): Promise<Response> => {
        if (held && url === "/api/task-workspaces/reconciliation") {
          return Promise.resolve(
            json({
              report: {
                entries: [{ workspaceId: "ws-1", status: "locked", runHold: "retained-undo" }],
              },
            }),
          );
        }
        return (
          workspaceReadResponse(state, url, requestMethod(init)) ?? Promise.resolve(json({}, 404))
        );
      });
      vi.stubGlobal("fetch", fetchMock);
      const { result } = renderHook(() => useActiveWorkspaceState());

      await act(async () => {
        expect(await result.current.refresh()).toBe(true);
      });
      expect(result.current).toMatchObject({
        activeRoot: "/wt/1",
        runHold: "retained-undo",
        error: null,
        readFailed: false,
      });

      held = false;
      await act(async () => {
        expect(await result.current.refresh()).toBe(true);
      });
      expect(reconciliationCount(fetchMock)).toBe(2);
      expect(result.current.activeRoot).toBe("/wt/1");
      expect(result.current.runHold).toBeUndefined();
    });

    it("re-verifies an unchanged workspace identity when the app session changes", async (): Promise<void> => {
      const fetchMock = installRouter(boundState());
      const { result } = renderHook(() => useActiveWorkspaceState());
      await act(async () => {
        await result.current.refresh();
      });
      expect(reconciliationCount(fetchMock)).toBe(1);

      act(() => {
        notifyCodingAppSessionEstablished();
      });
      await waitFor(() => {
        expect(result.current.loading).toBe(false);
        expect(reconciliationCount(fetchMock)).toBe(2);
      });
    });

    it("re-verifies an unchanged workspace identity when the Workbench slot changes", async (): Promise<void> => {
      const fetchMock = installRouter(boundState());
      const { rerender, result } = renderHook(({ slot }) => useActiveWorkspaceState(slot), {
        initialProps: { slot: 1 },
      });
      await act(async () => {
        await result.current.refresh();
      });
      expect(reconciliationCount(fetchMock)).toBe(1);

      const priorSlot = result.current;
      const requestCount = fetchMock.mock.calls.length;
      rerender({ slot: 2 });
      await act(async () => {
        expect(await priorSlot.refresh()).toBe(false);
        expect(await priorSlot.clearActive()).toBe(false);
      });
      expect(fetchMock.mock.calls).toHaveLength(requestCount);

      await act(async () => {
        await result.current.refresh();
      });
      expect(reconciliationCount(fetchMock)).toBe(2);
      expect(result.current.activeRoot).toBe("/wt/1");
    });

    it.each(["returning to a slot", "re-pairing the slot"] as const)(
      "keeps saved workspace callbacks retired after %s",
      async (transition): Promise<void> => {
        const fetchMock = installRouter(boundState());
        const { rerender, result } = renderHook(({ slot }) => useActiveWorkspaceState(slot), {
          initialProps: { slot: 1 },
        });
        await act(async () => {
          expect(await result.current.refresh()).toBe(true);
        });
        const priorScope = result.current;

        if (transition === "returning to a slot") {
          rerender({ slot: 2 });
          rerender({ slot: 1 });
        } else {
          act(() => {
            notifyCodingAppSessionEstablished();
          });
          await waitFor(() => {
            expect(reconciliationCount(fetchMock)).toBe(2);
            expect(result.current.loading).toBe(false);
          });
        }

        const requestCount = fetchMock.mock.calls.length;
        await act(async () => {
          expect(await priorScope.refresh()).toBe(false);
          expect(await priorScope.clearActive()).toBe(false);
        });
        expect(fetchMock.mock.calls).toHaveLength(requestCount);
        await act(async () => {
          expect(await result.current.refresh()).toBe(true);
        });
        expect(result.current.activeRoot).toBe("/wt/1");
      },
    );

    function parkedWorkspaceClear(): {
      state: RouterState;
      entered: Promise<undefined>;
      release: (response: Response) => void;
      selectionEntered: Promise<undefined>;
      releaseSelection: (response: Response) => void;
      fetchMock: ReturnType<typeof vi.fn>;
    } {
      const state = boundState();
      const sibling = boundState();
      sibling.instances = [instance("ws-2", "/wt/2")];
      activateWorkspace(sibling, "ws-2");
      const entered = deferred<undefined>();
      const released = deferred<Response>();
      const selectionEntered = deferred<undefined>();
      const releasedSelection = deferred<Response>();
      const fetchMock = vi.fn((url: string, init?: RequestInit): Promise<Response> => {
        const method = requestMethod(init);
        const slot = new Headers(init?.headers).get(WORKBENCH_SLOT_HEADER);
        if (url === "/api/task-workspaces/active" && method === "DELETE") {
          entered.resolve(undefined);
          return released.promise;
        }
        if (url === "/api/task-workspaces/active" && method === "POST") {
          selectionEntered.resolve(undefined);
          return releasedSelection.promise;
        }
        return (
          workspaceReadResponse(slot === "1" ? sibling : state, url, method) ??
          Promise.resolve(json({}, 404))
        );
      });
      vi.stubGlobal("fetch", fetchMock);
      return {
        state,
        entered: entered.promise,
        release: released.resolve,
        selectionEntered: selectionEntered.promise,
        releaseSelection: releasedSelection.resolve,
        fetchMock,
      };
    }

    it.each(["re-pairing", "returning to the slot", "reopening the slot"] as const)(
      "reconciles a late applied write through the current scope after %s",
      async (transition): Promise<void> => {
        const { state, entered, release, fetchMock } = parkedWorkspaceClear();
        const renderScope = (): RenderHookResult<
          ReturnType<typeof useActiveWorkspaceState>,
          { slot: number }
        > => renderHook(({ slot }) => useActiveWorkspaceState(slot), { initialProps: { slot: 0 } });
        const prior = renderScope();
        await act(async () => {
          expect(await prior.result.current.refresh()).toBe(true);
        });
        let oldMutation!: Promise<boolean>;
        act(() => {
          oldMutation = prior.result.current.clearActive();
        });
        await entered;

        let current = prior;
        if (transition === "re-pairing") {
          await act(async () => {
            notifyCodingAppSessionEstablished();
          });
        } else {
          if (transition === "reopening the slot") {
            prior.unmount();
            current = renderScope();
          } else {
            prior.rerender({ slot: 1 });
            await act(async () => {
              expect(await prior.result.current.refresh()).toBe(true);
            });
            expect(prior.result.current.activeRoot).toBe("/wt/2");
            prior.rerender({ slot: 0 });
          }
          await act(async () => {
            expect(await current.result.current.refresh()).toBe(true);
          });
        }
        expect(current.result.current.activeRoot).toBe("/wt/1");

        const requestCount = fetchMock.mock.calls.length;
        state.active = null;
        await act(async () => {
          release(json({ active: null }));
          expect(await oldMutation).toBe(true);
        });
        await waitFor(() => {
          expect(current.result.current.activeRoot).toBeNull();
        });
        expect(fetchMock.mock.calls.slice(requestCount).map(([url]) => url)).toEqual([
          "/api/task-workspaces/active",
          "/api/task-workspaces",
        ]);
      },
    );

    it.each([
      { transition: "re-pair", pauseAt: "provision", expected: ["provision"] },
      { transition: "retarget", pauseAt: "verify", expected: ["provision", "verify"] },
      {
        transition: "same owner",
        pauseAt: "verify",
        expected: ["provision", "verify", "activate"],
      },
    ] as const)(
      "dispatches only owned managed workspace writes after $transition",
      async ({ transition, pauseAt, expected }) => {
        const { entered, resume, writes } = parkedWorkbenchBinding(pauseAt);
        const { result, rerender } = renderHook((root) => useHeldCheckout(root, "worktree"), {
          initialProps: "/repo",
        });
        act(() => {
          result.current.location.requestSelection({ kind: "repository", root: "/chosen" });
          rerender("/chosen");
        });
        await entered;

        if (transition === "re-pair") act(() => notifyCodingAppSessionEstablished());
        if (transition === "retarget") act(() => rerender("/another"));
        await act(async () => resume());
        await waitFor(() => expect(result.current.location.pending).toBe(false));

        expect(writes).toEqual(expected);
        expect(result.current.location.error).toBe(false);
      },
    );

    it.each(["unhealthy", "rejected"] as const)(
      "refreshes the current slot for a retired Setup provision after %s verification",
      async (outcome) => {
        const { entered, resume, writes, activeReads } = parkedWorkbenchBinding("verify");
        const view = render(<SlotBackedSetup root="/chosen" />);
        const button = screen.getByRole("button", { name: "Bind workspace" });
        await waitFor(() => expect(button).toBeEnabled());
        fireEvent.click(button);
        await waitFor(() => expect(writes).toContain("verify"));
        await entered;

        view.rerender(<SlotBackedSetup root="/another" />);
        const readsBefore = activeReads();
        const response =
          outcome === "unhealthy"
            ? json({
                report: { entries: [{ workspaceId: "worktree-proposed", status: "drifted" }] },
              })
            : json({ error: { code: "UNAVAILABLE", message: "read failed" } }, 503);
        await act(async () => resume(response));

        expect(writes).toEqual(["provision", "verify"]);
        expect(activeReads()).toBe(readsBefore + 1);
      },
    );

    it("refreshes the current slot after an old final activation refuses its already-provisioned tree", async () => {
      const { entered, resume, writes, activeReads } = parkedWorkbenchBinding("activate");
      const { result, rerender } = renderHook((root) => useHeldCheckout(root, "worktree"), {
        initialProps: "/repo",
      });
      act(() => {
        result.current.location.requestSelection({ kind: "repository", root: "/chosen" });
        rerender("/chosen");
      });
      await entered;
      act(() => rerender("/another"));
      const readsBefore = activeReads();
      await act(async () => resume(json({ error: { code: "RUN_ACTIVE", message: "held" } }, 409)));

      expect(writes).toEqual(["provision", "verify", "activate"]);
      expect(activeReads()).toBe(readsBefore + 1);
      expect(result.current.location.error).toBe(false);
    });

    it.each(["re-pair", "newer workspace mutation"] as const)(
      "stops an active workspace provision before its next write after %s",
      async (retirement) => {
        const { entered, resume, writes } = parkedWorkbenchBinding("provision");
        const { result } = renderHook(() => useActiveWorkspaceState());
        let outcome!: Promise<boolean>;
        act(() => {
          outcome = result.current.provision({
            root: "/chosen",
            taskId: "chosen",
            baseBranch: "main",
          });
        });
        await entered;

        if (retirement === "re-pair") {
          act(() => notifyCodingAppSessionEstablished());
        } else {
          await act(async () => {
            expect(await result.current.clearActive()).toBe(true);
          });
        }
        await act(async () => {
          resume();
          expect(await outcome).toBe(false);
        });

        expect(writes).toEqual(["provision"]);
        expect(result.current.error).toBeNull();
      },
    );

    it("reconciles an applied checkout selection after its Workbench re-pairs", async () => {
      const current = boundState();
      const entered = deferred<undefined>();
      const released = deferred<Response>();
      const fetchMock = vi.fn((url: string, init?: RequestInit): Promise<Response> => {
        if (url === "/api/task-workspaces/local" && requestMethod(init) === "POST") {
          entered.resolve(undefined);
          return released.promise;
        }
        if (url === "/api/projects") return Promise.resolve(json({ projects: [] }));
        return (
          workspaceReadResponse(current, url, requestMethod(init)) ?? Promise.resolve(json({}, 404))
        );
      });
      vi.stubGlobal("fetch", fetchMock);
      const { result, rerender } = renderHook(useHeldCheckout, { initialProps: "/repo" });
      await act(async () => {
        expect(await result.current.workspace.refresh()).toBe(true);
      });
      act(() => {
        result.current.location.requestSelection({ kind: "repository", root: "/chosen" });
        rerender("/chosen");
      });
      await entered.promise;
      act(() => notifyCodingAppSessionEstablished());
      expect(result.current.workspace.activeRoot).toBe("/wt/1");

      current.active = {
        instance: {
          ...instance("ws-chosen", "/chosen"),
          repositoryRoot: "/chosen",
          taskBranch: "main",
          executionLocation: "local",
        },
        binding: binding("ws-chosen", "/chosen"),
        pointer: {},
      };
      await act(async () => released.resolve(json({ active: current.active })));
      await waitFor(() => expect(result.current.workspace.activeRoot).toBe("/chosen"));
      expect(result.current.location.error).toBe(false);
      expect(result.current.location.ready).toBe(false);
      const writes = fetchMock.mock.calls.filter(([url]) => url === "/api/task-workspaces/local");
      expect(writes).toHaveLength(1);
    });

    it("keeps another slot isolated when an old clear settles", async (): Promise<void> => {
      const { state, entered, release, fetchMock } = parkedWorkspaceClear();
      const { rerender, result } = renderHook(({ slot }) => useActiveWorkspaceState(slot), {
        initialProps: { slot: 0 },
      });
      await act(async () => {
        expect(await result.current.refresh()).toBe(true);
      });
      let oldMutation!: Promise<boolean>;
      act(() => {
        oldMutation = result.current.clearActive();
      });
      await entered;
      rerender({ slot: 1 });
      await act(async () => {
        expect(await result.current.refresh()).toBe(true);
      });
      expect(result.current.activeRoot).toBe("/wt/2");

      const requestCount = fetchMock.mock.calls.length;
      state.active = null;
      await act(async () => {
        release(json({ active: null }));
        expect(await oldMutation).toBe(true);
      });
      expect(fetchMock.mock.calls).toHaveLength(requestCount);
      expect(result.current.activeRoot).toBe("/wt/2");
    });

    it.each(["current mutation pending", "read already started"] as const)(
      "keeps late-write reconciliation pending through a newer refusal with %s",
      async (order): Promise<void> => {
        const { state, entered, release, selectionEntered, releaseSelection, fetchMock } =
          parkedWorkspaceClear();
        const { result } = renderHook(() => useActiveWorkspaceState());
        await act(async () => {
          expect(await result.current.refresh()).toBe(true);
        });
        let oldMutation!: Promise<boolean>;
        act(() => {
          oldMutation = result.current.clearActive();
        });
        await entered;
        await act(async () => {
          notifyCodingAppSessionEstablished();
        });

        const read = deferred<Response>();
        const readEntered = deferred<undefined>();
        state.active = null;
        if (order === "read already started") {
          fetchMock.mockImplementationOnce(() => {
            readEntered.resolve(undefined);
            return read.promise;
          });
          act(() => {
            release(json({ active: null }));
          });
          await readEntered.promise;
          expect(fetchMock.mock.lastCall?.[0]).toBe("/api/task-workspaces/active");
          await expect(oldMutation).resolves.toBe(true);
        }

        let currentMutation!: Promise<boolean>;
        act(() => {
          currentMutation = result.current.switchTo("ws-1");
        });
        await selectionEntered;
        const requestCount = fetchMock.mock.calls.length;
        await act(async () => {
          if (order === "current mutation pending") release(json({ active: null }));
          else read.resolve(json({ active: null }));
          expect(await oldMutation).toBe(true);
        });
        expect(fetchMock.mock.calls).toHaveLength(requestCount);
        expect(result.current.switching).toBe(true);
        await act(async () => {
          releaseSelection(json({ error: { code: "BUSY", message: "Workspace is busy." } }, 409));
          expect(await currentMutation).toBe(false);
        });
        expect(result.current.activeRoot).toBeNull();
        expect(result.current.errorCode).toBe("BUSY");
        expect(result.current.switching).toBe(false);
      },
    );

    it.each([409, 503])(
      "uses the current scope to settle an old clear with HTTP %i according to write certainty",
      async (status): Promise<void> => {
        const { state, entered, release, fetchMock } = parkedWorkspaceClear();
        const { result } = renderHook(() => useActiveWorkspaceState());
        await act(async () => {
          expect(await result.current.refresh()).toBe(true);
        });
        let oldMutation!: Promise<boolean>;
        act(() => {
          oldMutation = result.current.clearActive();
        });
        await entered;
        await act(async () => {
          notifyCodingAppSessionEstablished();
        });
        const requestCount = fetchMock.mock.calls.length;
        if (status === 503) state.active = null;
        await act(async () => {
          release(
            json({ error: { code: "UNAVAILABLE", message: "Workspace clear failed." } }, status),
          );
          expect(await oldMutation).toBe(false);
        });
        await waitFor(() => {
          expect(result.current.error).toBeNull();
          expect(result.current.activeRoot).toBe(status === 409 ? "/wt/1" : null);
        });
        expect(fetchMock.mock.calls).toHaveLength(requestCount + (status === 409 ? 0 : 2));
      },
    );

    it("keeps a new pairing's workspace switches independent of a retired switch queue", async (): Promise<void> => {
      const state = boundState();
      state.instances = [...state.instances, instance("ws-2", "/wt/2")];
      const firstSwitch = deferred<Response>();
      const selected: string[] = [];
      const fetchMock = vi.fn((url: string, init?: RequestInit): Promise<Response> => {
        const method = requestMethod(init);
        if (url === "/api/task-workspaces/active" && method === "POST") {
          const workspaceId = requestedWorkspaceId(init);
          selected.push(workspaceId);
          if (selected.length === 1) return firstSwitch.promise;
          const target = activateWorkspace(state, workspaceId);
          return Promise.resolve(json({ instance: target, binding: state.active?.binding }));
        }
        return workspaceReadResponse(state, url, method) ?? Promise.resolve(json({}, 404));
      });
      vi.stubGlobal("fetch", fetchMock);
      const { result } = renderHook(() => useActiveWorkspaceState());
      let oldSwitch!: Promise<boolean>;
      let queuedSwitch!: Promise<boolean>;
      act(() => {
        oldSwitch = result.current.switchTo("ws-1");
        queuedSwitch = result.current.switchTo("ws-1");
      });

      try {
        expect(selected).toEqual(["ws-1"]);
        await act(async () => {
          notifyCodingAppSessionEstablished();
        });
        expect(result.current.loading).toBe(false);

        let newSwitch!: Promise<boolean>;
        act(() => {
          newSwitch = result.current.switchTo("ws-2");
        });
        expect(selected).toEqual(["ws-1", "ws-2"]);
        await act(async () => {
          expect(await newSwitch).toBe(true);
        });
      } finally {
        await act(async () => {
          firstSwitch.resolve(
            json({ instance: state.instances[0], binding: binding("ws-1", "/wt/1") }),
          );
          expect(await oldSwitch).toBe(true);
          expect(await queuedSwitch).toBe(false);
        });
      }
      expect(selected).toEqual(["ws-1", "ws-2"]);
      expect(result.current.activeRoot).toBe("/wt/2");
    });

    // The counterpart of the pin above, and the reason it must not be a session-wide latch:
    // `switchTo` routes through the very same `reload`, so a "verified once this session" flag
    // would let every workspace activated after the first one claim its binding WITHOUT the pass.
    // `setActiveTaskWorkspace` does not reconcile, so a newly activated pointer carries no more
    // runtime start authority than a restored one (F-09b).
    it("re-verifies every newly activated workspace, including a switch back", async (): Promise<void> => {
      const first = instance("ws-1", "/wt/1");
      const second = instance("ws-2", "/wt/2");
      const state: RouterState = {
        active: { instance: first, binding: binding("ws-1", "/wt/1"), pointer: {} },
        instances: [first, second],
      };
      const fetchMock = installRouter(state);
      const { result } = renderHook(() => useActiveWorkspaceState());
      await act(async (): Promise<void> => {
        await result.current.refresh();
      });
      await act(async (): Promise<void> => {
        await result.current.refresh();
      });
      expect(reconciliationCount(fetchMock)).toBe(1);

      await act(async (): Promise<void> => {
        await result.current.switchTo("ws-2");
      });
      expect(result.current.activeRoot).toBe("/wt/2");
      expect(reconciliationCount(fetchMock)).toBe(2);

      // Switching back re-verifies rather than reusing the earlier verdict: ws-1 may have drifted
      // while ws-2 was the bound workspace.
      await act(async (): Promise<void> => {
        await result.current.switchTo("ws-1");
      });
      expect(result.current.activeRoot).toBe("/wt/1");
      expect(reconciliationCount(fetchMock)).toBe(3);
      expect(result.current.error).toBeNull();
    });

    it("refuses to claim a switched-to binding the verification pass rejects", async (): Promise<void> => {
      const first = instance("ws-1", "/wt/1");
      const second = instance("ws-2", "/wt/2");
      const state: RouterState = {
        active: { instance: first, binding: binding("ws-1", "/wt/1"), pointer: {} },
        instances: [first, second],
      };
      const fetchMock = installRouter(state, (workspaceId) =>
        workspaceId === "ws-2" ? "stale-pointer" : "healthy",
      );
      const { result } = renderHook(() => useActiveWorkspaceState());
      await act(async (): Promise<void> => {
        await result.current.refresh();
      });
      expect(result.current.activeRoot).toBe("/wt/1");

      await act(async (): Promise<void> => {
        await result.current.switchTo("ws-2");
      });
      // The pass ran for the newly activated workspace and rejected it, so no surface ever claims
      // ws-2; the previously verified binding is preserved and the failure surfaced instead.
      expect(reconciliationCount(fetchMock)).toBe(2);
      expect(result.current.activeInstance?.workspaceId).not.toBe("ws-2");
      expect(result.current.activeRoot).toBe("/wt/1");
      expect(result.current.error).toContain("re-verification");
    });

    it("refuses to claim a restored binding the verification pass rejected", async (): Promise<void> => {
      const state = boundState();
      const fetchMock = installRouter(state);
      // The pass rejects the workspace while the persisted view still claims healthy — the
      // contradiction must fail closed instead of rendering a ready-looking workspace.
      fetchMock.mockImplementation((url: string, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === "/api/task-workspaces/reconciliation" && method === "POST") {
          return Promise.resolve(
            json({ report: { entries: [{ workspaceId: "ws-1", status: "stale-pointer" }] } }),
          );
        }
        if (url.startsWith("/api/task-workspaces/active") && method === "GET") {
          return Promise.resolve(json({ active: state.active }));
        }
        if (url.startsWith("/api/task-workspaces?") && method === "GET") {
          return Promise.resolve(json({ instances: state.instances }));
        }
        return Promise.resolve(json({}, 404));
      });
      const { result } = renderHook(() => useActiveWorkspaceState());
      await act(async (): Promise<void> => {
        await result.current.refresh();
      });
      expect(result.current.activeBinding).toBeNull();
      expect(result.current.error).toContain("re-verification");
    });

    it("keeps a reconciled non-healthy binding visible instead of hiding it", async (): Promise<void> => {
      const state = boundState();
      const drifted = { ...instance("ws-1", "/wt/1"), health: "drifted" as const };
      const fetchMock = installRouter(state);
      fetchMock.mockImplementation((url: string, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === "/api/task-workspaces/reconciliation" && method === "POST") {
          // The pass persisted its verdict; the re-read below returns the drifted truth.
          state.active = { instance: drifted, binding: binding("ws-1", "/wt/1"), pointer: {} };
          return Promise.resolve(
            json({ report: { entries: [{ workspaceId: "ws-1", status: "drifted" }] } }),
          );
        }
        if (url.startsWith("/api/task-workspaces/active") && method === "GET") {
          return Promise.resolve(json({ active: state.active }));
        }
        if (url.startsWith("/api/task-workspaces?") && method === "GET") {
          return Promise.resolve(json({ instances: state.instances }));
        }
        return Promise.resolve(json({}, 404));
      });
      const { result } = renderHook(() => useActiveWorkspaceState());
      await act(async (): Promise<void> => {
        await result.current.refresh();
      });
      // Drifted worktrees stay visible (#1990) — readiness is blocked by the non-healthy health,
      // not by hiding the binding.
      expect(result.current.activeInstance?.health).toBe("drifted");
      expect(result.current.error).toBeNull();
    });

    it("surfaces a failed verification pass as an error instead of claiming readiness", async () => {
      const state = boundState();
      const fetchMock = installRouter(state);
      fetchMock.mockImplementation((url: string, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === "/api/task-workspaces/reconciliation" && method === "POST") {
          return Promise.resolve(
            json({ error: { code: "INTERNAL", message: "reconciliation unavailable" } }, 500),
          );
        }
        if (url.startsWith("/api/task-workspaces/active") && method === "GET") {
          return Promise.resolve(json({ active: state.active }));
        }
        if (url.startsWith("/api/task-workspaces?") && method === "GET") {
          return Promise.resolve(json({ instances: state.instances }));
        }
        return Promise.resolve(json({}, 404));
      });
      const { result } = renderHook(() => useActiveWorkspaceState());
      await act(async (): Promise<void> => {
        await result.current.refresh();
      });
      expect(result.current.activeBinding).toBeNull();
      expect(result.current.error).toBe("reconciliation unavailable");
    });
  });
});
