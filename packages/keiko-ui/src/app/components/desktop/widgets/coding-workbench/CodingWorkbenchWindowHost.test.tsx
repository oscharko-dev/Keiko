// #3563 review: `CodingWorkbenchWindowHost.tsx` (the thin adapter between the windows registry and
// `CodingWorkbenchWindow`) forwards a successful bind to `context.updateCfg({ repositoryPath })`
// so the next time this window opens it seeds from the bound repository. This test pins that
// without loading the full runtime (the window itself is fully mocked here).
//
// #A review: a repository/branch pick is local window state until Start, not a failure, so the
// routine `reportClientDiagnostic` calls this host used to make on every selection were removed —
// they surfaced server-side as warn-level client failures for an ordinary pick.

import { describe, expect, it, vi } from "vitest";
import { act, render, waitFor } from "@testing-library/react";
import { createRef, useContext, type ContextType, type ReactElement } from "react";
import type { WorkspaceBinding, WorkspaceInstance } from "@oscharko-dev/keiko-contracts";
import {
  WIN_TYPES,
  registerWindowRender,
  type WindowCfgRecord,
  type WindowRenderContext,
} from "../../windows/WindowsRegistry";
import { WindowFrame } from "../../windows/WindowFrame";
import type { AppWindow } from "../../windows/types";
import { selectableRepositories } from "./codingWorkbenchRepositories";
import {
  folderSelectionViewFixture,
  workspaceApiFixture,
} from "@/test-utils/workspace-api-fixture";
import {
  ActiveWorkspaceProvider,
  type ActiveWorkspaceApi,
} from "../../context/ActiveWorkspaceContext";
import { CodingWorkbenchWindowHost } from "./CodingWorkbenchWindowHost";
import { WorkbenchRepositoryCatalog } from "./CodingWorkbenchRepositorySelector";
import type { CodingWorkbenchGitTarget } from "./CodingWorkbenchWindow";
import type { WorkPlaceRecord } from "./workbenchWorkPlace";

interface WindowProps {
  readonly windowFrontmost?: boolean | undefined;
  readonly selectedRoot?: string | undefined;
  readonly selectedBranch?: string | undefined;
  readonly registrationStatus?: "pending" | "unavailable" | undefined;
  readonly registeredRepository?: string | undefined;
  readonly selectedLocation?: "local" | "worktree" | undefined;
  readonly workPlaces?: WorkPlaceRecord | undefined;
  readonly onRecordWorkPlace?: (record: WorkPlaceRecord) => void;
  readonly onPlaceRefused?: (root: string, place: "local" | "worktree") => void;
  readonly historySelection?: string | undefined;
  readonly onHistorySelectionHandled?: () => void;
  readonly onOpenHistory?: () => void;
  readonly onOpenGit?: (target: CodingWorkbenchGitTarget) => void;
  readonly onSelectRepository?: (root: string) => void;
  readonly savedNewPlace?: string | undefined;
  readonly onSaveNewPlace?: (saved: string | undefined) => void;
  readonly onKeepPreviousPlace?: (instance: WorkspaceInstance) => void;
  readonly onSelectBranch?: (branch: string, repositoryRoot: string | null) => void;
  readonly onSelectLocation?: (location: "local" | "worktree") => void;
  readonly onPinRepository?: (root: string) => void;
  readonly activationTrigger?: string | undefined;
  readonly leftRun?: string | undefined;
  readonly onLeftRun?: (runId: string | undefined) => void;
  readonly taskSeed?: { readonly id: string; readonly text: string } | undefined;
  readonly onTaskSeedHandled?: () => void;
}

vi.mock("./codingWorkbenchRepositories", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./codingWorkbenchRepositories")>()),
  selectableRepositories: vi.fn().mockResolvedValue([]),
}));

const windowRendered = vi.hoisted(() => vi.fn<(props: WindowProps) => void>());
const catalogRendered = vi.hoisted(() =>
  vi.fn<(catalog: ContextType<typeof WorkbenchRepositoryCatalog>) => void>(),
);
const diagnostics = vi.hoisted(() => ({ writes: [] as string[] }));

vi.mock("./CodingWorkbenchWindow", () => ({
  CodingWorkbenchWindow: (props: WindowProps): null => {
    windowRendered(props);
    catalogRendered(useContext(WorkbenchRepositoryCatalog));
    return null;
  },
}));

vi.mock("@/lib/client-diagnostics", () => ({
  reportClientDiagnostic: (note: string): void => {
    diagnostics.writes.push(note);
  },
}));

// The routine mount report (#4068) is observed on its own; the #A pins below keep proving that a
// repository or branch pick reports nothing.
const repositoryResolved = vi.hoisted(() => vi.fn<(source: string) => void>());
vi.mock("@/lib/coding-workbench-interaction", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/coding-workbench-interaction")>()),
  reportCodingWorkbenchRepositoryResolved: repositoryResolved,
}));

function contextFixture(overrides: Partial<WindowRenderContext> = {}): WindowRenderContext {
  return {
    windowId: "window-1",
    linkedRoot: null,
    linkedFilePath: undefined,
    linkedRoots: [],
    linkedCapsuleIds: [],
    linkedCapsuleSetIds: [],
    linkedFigmaSnapshotRunIds: [],
    selectedRoot: null,
    activeRoot: null,
    activeBinding: null,
    updateCfg: vi.fn(),
    openWindow: vi.fn(() => "opened-window-id"),
    focusWindow: vi.fn(),
    updateWindow: vi.fn(),
    updateWindowCfg: vi.fn(),
    openEditorFile: vi.fn(() => ({ kind: "opened", windowId: "editor-1" })),
    ...overrides,
  } as WindowRenderContext;
}

const BOUND: WorkspaceBinding = {
  schemaVersion: "1",
  workspaceId: "ws-bound",
  taskId: "task-bound",
  activeRoot: "/repos/bound",
  boundSurfaces: [],
  gitDeliveryRoot: "/repos/bound",
  editorProjectRoot: "/repos/bound",
};

function workspaceState(
  state: Partial<Pick<ActiveWorkspaceApi, "loading" | "error" | "readFailed" | "activeBinding">>,
): ActiveWorkspaceApi {
  const activeBinding = state.activeBinding ?? null;
  return {
    instances: [],
    activeBinding,
    activeInstance: null,
    activeRoot: activeBinding?.activeRoot ?? null,
    loading: state.loading ?? false,
    switching: false,
    error: state.error ?? null,
    errorCode: null,
    readFailed: state.readFailed ?? false,
    inventoryUnavailable: false,
  } as unknown as ActiveWorkspaceApi;
}

function renderHost(
  cfg: WindowCfgRecord,
  overrides: Partial<WindowRenderContext> = {},
): WindowRenderContext {
  const context = contextFixture(overrides);
  render(<CodingWorkbenchWindowHost cfg={cfg} context={context} />);
  return context;
}

describe("CodingWorkbenchWindowHost", () => {
  it("uses a verified execution root for a restored link and holds its choices if the registration changes", async () => {
    const alias = "/repos/linked";
    const physical = "/repos/checkout";
    const updateCfg = vi.fn();
    const project = {
      path: alias,
      name: "Linked project",
      favorite: false,
      available: true,
      workspaceAvailable: true,
      workspaceRoot: physical,
      createdAt: 1,
      lastOpenedAt: 1,
    };
    vi.mocked(selectableRepositories).mockResolvedValueOnce([project]);
    const cfg = {
      repositoryPath: alias,
      targetBranch: "release",
      targetBranchRoot: alias,
      executionLocation: "worktree",
      executionLocationRoot: alias,
      followedWorktreeRoots: [alias],
    };
    const context = contextFixture({ updateCfg });
    const rendered = render(<CodingWorkbenchWindowHost cfg={cfg} context={context} />);
    await waitFor(() =>
      expect(windowRendered.mock.lastCall?.[0]).toMatchObject({
        selectedRoot: physical,
        registeredRepository: alias,
        selectedBranch: "release",
        selectedLocation: "worktree",
        workPlaces: { worktreeRoots: [physical] },
      }),
    );
    expect(updateCfg).toHaveBeenCalledWith({ repositoryAliasBinding: [alias, physical] });
    rendered.rerender(
      <CodingWorkbenchWindowHost
        cfg={{ ...cfg, repositoryAliasBinding: [alias, physical] }}
        context={context}
      />,
    );
    updateCfg.mockClear();
    act(() => windowRendered.mock.lastCall?.[0].onSelectRepository?.(physical));
    expect(updateCfg).not.toHaveBeenCalled();
    let failRead: (error: Error) => void = () => undefined;
    vi.mocked(selectableRepositories).mockReturnValueOnce(
      new Promise((_, reject) => {
        failRead = reject;
      }),
    );
    act(() => window.dispatchEvent(new Event("focus")));
    expect(windowRendered.mock.lastCall?.[0]).toMatchObject({ registrationStatus: "pending" });
    await act(async () => failRead(new Error("Offline")));
    expect(windowRendered.mock.lastCall?.[0]).toMatchObject({ registrationStatus: "unavailable" });
    vi.mocked(selectableRepositories).mockResolvedValueOnce([
      { ...project, workspaceRoot: "/repos/replacement" },
    ]);
    act(() => window.dispatchEvent(new Event("focus")));
    await waitFor(() =>
      expect(windowRendered.mock.lastCall?.[0]).toMatchObject({
        selectedRoot: physical,
        registeredRepository: alias,
        registrationStatus: "unavailable",
      }),
    );
  });

  it.each(["/repos/link", "/repos/checkout"])(
    "keeps the equivalence of a saved registration and checkout for %s without a catalog read",
    async (repositoryPath) => {
      const alias = "/repos/link";
      const physical = "/repos/checkout";
      let refuse: (error: Error) => void = () => undefined;
      vi.mocked(selectableRepositories).mockReturnValueOnce(
        new Promise((_, reject) => {
          refuse = reject;
        }),
      );
      const cfg = {
        repositoryPath,
        repositoryAliasBinding: [alias, physical],
        executionLocation: "worktree",
        executionLocationRoot: repositoryPath,
      };
      renderHost(cfg);
      const selection = {
        selectedRoot: physical,
        registeredRepository: alias,
        selectedLocation: "worktree",
      };
      expect(windowRendered.mock.lastCall?.[0]).toMatchObject({
        ...selection,
        registrationStatus: "pending",
      });
      await act(async () => refuse(new Error("Offline")));
      expect(windowRendered.mock.lastCall?.[0]).toMatchObject({
        ...selection,
        registrationStatus: "unavailable",
      });
    },
  );

  it("accepts a changed root only for the currently selected registration", async () => {
    const alias = "/repos/link";
    const previous = "/repos/previous";
    const replacement = "/repos/replacement";
    const cfg = {
      repositoryPath: alias,
      repositoryAliasBinding: [alias, previous],
      targetBranch: "release",
      targetBranchRoot: alias,
      executionLocation: "local",
      executionLocationRoot: alias,
      localWorkRoots: [alias],
    };
    const context = contextFixture();
    const view = render(<CodingWorkbenchWindowHost cfg={cfg} context={context} />);
    await waitFor(() => expect(catalogRendered.mock.lastCall?.[0]?.selection?.root).toBe(previous));
    const reconnect = catalogRendered.mock.lastCall?.[0]?.acceptReconnect;
    if (reconnect === undefined) throw new Error("Missing reconnect handler.");
    expect(reconnect(alias, previous, previous)).toBe(false);
    expect(reconnect(alias, previous, replacement)).toBe(true);
    expect(context.updateCfg).toHaveBeenLastCalledWith(
      expect.objectContaining({
        repositoryPath: alias,
        repositoryAliasBinding: [alias, replacement],
        targetBranch: undefined,
        executionLocation: undefined,
        localWorkRoots: [previous],
      }),
    );

    view.rerender(
      <CodingWorkbenchWindowHost cfg={{ repositoryPath: "/repos/other" }} context={context} />,
    );
    vi.mocked(context.updateCfg).mockClear();
    expect(reconnect(alias, previous, replacement)).toBe(false);
    expect(context.updateCfg).not.toHaveBeenCalled();
  });

  it("shows a verified registered link when History identifies its physical root", async () => {
    const alias = "/repos/linked";
    const physical = "/repos/checkout";
    vi.mocked(selectableRepositories).mockResolvedValueOnce([
      {
        path: alias,
        name: "Linked project",
        favorite: false,
        available: true,
        workspaceAvailable: true,
        workspaceRoot: physical,
        createdAt: 1,
        lastOpenedAt: 1,
      },
    ]);
    renderHost({ repositoryPath: physical });

    await waitFor(() =>
      expect(windowRendered.mock.lastCall?.[0].registrationStatus).toBeUndefined(),
    );
    expect(windowRendered.mock.lastCall?.[0]).toMatchObject({
      selectedRoot: physical,
      registeredRepository: alias,
    });
  });

  it("forwards the frame's frontmost transitions to its Coding Workbench", () => {
    const original = WIN_TYPES.coding.render;
    registerWindowRender("coding", (cfg, context) => (
      <CodingWorkbenchWindowHost cfg={cfg} context={context} />
    ));
    const win: AppWindow = {
      id: "coding-1",
      type: "coding",
      x: 0,
      y: 0,
      w: 640,
      h: 480,
      z: 1,
      max: false,
      zoom: 1,
      cfg: {},
    };
    const api = workspaceApiFixture();
    const wsRef = createRef<HTMLElement>();
    function frame(top: boolean): ReactElement {
      return (
        <WindowFrame
          win={win}
          top={top}
          connState={null}
          linkRevision={0}
          api={api}
          wsRef={wsRef}
        />
      );
    }
    windowRendered.mockClear();
    try {
      const view = render(frame(false));
      view.rerender(frame(true));
      view.rerender(frame(false));
      expect(windowRendered.mock.calls.map(([props]) => props.windowFrontmost)).toEqual([
        false,
        true,
        false,
      ]);
    } finally {
      registerWindowRender("coding", original);
    }
  });

  it("prefers the per-window cfg repository over the shared context selection", () => {
    windowRendered.mockClear();
    renderHost({ repositoryPath: "/repos/cfg" }, { selectedRoot: "/repos/shared" });
    const props = windowRendered.mock.calls.at(-1)?.[0];
    expect(props?.selectedRoot).toBe("/repos/cfg");
  });

  it("keeps the window repository when another surface selects a different one", () => {
    windowRendered.mockClear();
    diagnostics.writes = [];
    const context = contextFixture({ selectedRoot: "/repos/shared" });
    const view = render(
      <CodingWorkbenchWindowHost cfg={{ repositoryPath: "/repos/cfg" }} context={context} />,
    );
    expect(context.updateCfg).not.toHaveBeenCalled();

    view.rerender(
      <CodingWorkbenchWindowHost
        cfg={{ repositoryPath: "/repos/cfg" }}
        context={{ ...context, selectedRoot: "/repos/other" }}
      />,
    );

    expect(context.updateCfg).not.toHaveBeenCalled();
    expect(windowRendered.mock.calls.at(-1)?.[0]?.selectedRoot).toBe("/repos/cfg");
    expect(diagnostics.writes).toEqual([]);
  });

  it("keeps the per-window repository when the header moves onto that same repository", () => {
    const context = contextFixture({ selectedRoot: "/repos/shared" });
    const view = render(
      <CodingWorkbenchWindowHost cfg={{ repositoryPath: "/repos/cfg" }} context={context} />,
    );

    view.rerender(
      <CodingWorkbenchWindowHost
        cfg={{ repositoryPath: "/repos/cfg" }}
        context={{ ...context, selectedRoot: "/repos/cfg" }}
      />,
    );

    expect(context.updateCfg).not.toHaveBeenCalled();
  });

  it("seeds once from the shared selection when the cfg carries no repositoryPath", () => {
    windowRendered.mockClear();
    const context = contextFixture({ selectedRoot: "/repos/shared" });
    const view = render(<CodingWorkbenchWindowHost cfg={{}} context={context} />);
    view.rerender(
      <CodingWorkbenchWindowHost cfg={{}} context={{ ...context, selectedRoot: "/repos/other" }} />,
    );
    const props = windowRendered.mock.calls.at(-1)?.[0];
    expect(props?.selectedRoot).toBe("/repos/shared");
  });

  // A restored layout mounts the Workbench on first paint, before the shell's project has loaded.
  // The window must seed from that project once it arrives instead of keeping no repository and
  // showing the "Code setup" fallback for a project the shell already selected.
  it("seeds once from a shared selection that arrives after the window mounted", () => {
    windowRendered.mockClear();
    const context = contextFixture({ selectedRoot: null });
    const view = render(<CodingWorkbenchWindowHost cfg={{}} context={context} />);
    expect(windowRendered.mock.calls.at(-1)?.[0]?.selectedRoot).toBeUndefined();

    view.rerender(
      <CodingWorkbenchWindowHost
        cfg={{}}
        context={{ ...context, selectedRoot: "/repos/shared" }}
      />,
    );
    expect(windowRendered.mock.calls.at(-1)?.[0]?.selectedRoot).toBe("/repos/shared");

    view.rerender(
      <CodingWorkbenchWindowHost cfg={{}} context={{ ...context, selectedRoot: "/repos/other" }} />,
    );
    expect(windowRendered.mock.calls.at(-1)?.[0]?.selectedRoot).toBe("/repos/shared");
    expect(context.updateCfg).not.toHaveBeenCalled();
  });

  it("never seeds from the shell once an active task-workspace binding decided the window", () => {
    windowRendered.mockClear();
    const binding: WorkspaceBinding = {
      schemaVersion: "1",
      workspaceId: "ws-bound",
      taskId: "task-bound",
      activeRoot: "/repos/bound",
      boundSurfaces: [],
      gitDeliveryRoot: "/repos/bound",
      editorProjectRoot: "/repos/bound",
    };
    const context = contextFixture({ selectedRoot: null, activeBinding: binding });
    const view = render(<CodingWorkbenchWindowHost cfg={{}} context={context} />);

    view.rerender(
      <CodingWorkbenchWindowHost
        cfg={{}}
        context={{ ...context, activeBinding: null, selectedRoot: "/repos/shared" }}
      />,
    );

    expect(windowRendered.mock.calls.at(-1)?.[0]?.selectedRoot).toBeUndefined();
  });

  // #4271: before the task-workspace state has answered, a null binding means "not read yet", not
  // "unbound". Seeding from the shell's project then bound that folder in place of the active task
  // workspace whenever the project loaded first.
  it("waits for the task-workspace read before deciding between the shell and a binding", () => {
    windowRendered.mockClear();
    diagnostics.writes = [];
    const context = contextFixture({ selectedRoot: "/repos/shell", activeBinding: null });
    const view = render(
      <ActiveWorkspaceProvider value={workspaceState({ loading: true })}>
        <CodingWorkbenchWindowHost cfg={{}} context={context} />
      </ActiveWorkspaceProvider>,
    );
    expect(windowRendered.mock.calls.at(-1)?.[0]?.selectedRoot).toBeUndefined();

    view.rerender(
      <ActiveWorkspaceProvider value={workspaceState({ activeBinding: BOUND })}>
        <CodingWorkbenchWindowHost cfg={{}} context={{ ...context, activeBinding: BOUND }} />
      </ActiveWorkspaceProvider>,
    );
    view.rerender(
      <ActiveWorkspaceProvider value={workspaceState({})}>
        <CodingWorkbenchWindowHost cfg={{}} context={context} />
      </ActiveWorkspaceProvider>,
    );

    expect(windowRendered.mock.calls.at(-1)?.[0]?.selectedRoot).toBeUndefined();
    expect(diagnostics.writes).toEqual([
      "[keiko] coding workbench interaction: repository-seed-skipped",
    ]);
  });

  it("seeds from the shell once the task-workspace read answered without a binding", () => {
    windowRendered.mockClear();
    diagnostics.writes = [];
    const context = contextFixture({ selectedRoot: "/repos/shell", activeBinding: null });
    const view = render(
      <ActiveWorkspaceProvider value={workspaceState({ loading: true })}>
        <CodingWorkbenchWindowHost cfg={{}} context={context} />
      </ActiveWorkspaceProvider>,
    );
    view.rerender(
      <ActiveWorkspaceProvider value={workspaceState({ error: "unavailable", readFailed: true })}>
        <CodingWorkbenchWindowHost cfg={{}} context={context} />
      </ActiveWorkspaceProvider>,
    );
    expect(windowRendered.mock.calls.at(-1)?.[0]?.selectedRoot).toBeUndefined();

    view.rerender(
      <ActiveWorkspaceProvider value={workspaceState({})}>
        <CodingWorkbenchWindowHost cfg={{}} context={context} />
      </ActiveWorkspaceProvider>,
    );
    view.rerender(
      <ActiveWorkspaceProvider value={workspaceState({})}>
        <CodingWorkbenchWindowHost cfg={{}} context={{ ...context, selectedRoot: "/repos/x" }} />
      </ActiveWorkspaceProvider>,
    );

    expect(windowRendered.mock.calls.at(-1)?.[0]?.selectedRoot).toBe("/repos/shell");
    expect(diagnostics.writes).toEqual(["[keiko] coding workbench interaction: repository-seeded"]);
  });

  it("follows a binding that is present even while a later read is pending or failed", () => {
    for (const state of [{ loading: true }, { error: "unavailable", readFailed: true }]) {
      windowRendered.mockClear();
      diagnostics.writes = [];
      const context = contextFixture({ selectedRoot: "/repos/shell", activeBinding: BOUND });
      const view = render(
        <ActiveWorkspaceProvider value={workspaceState({ ...state, activeBinding: BOUND })}>
          <CodingWorkbenchWindowHost cfg={{}} context={context} />
        </ActiveWorkspaceProvider>,
      );
      expect(windowRendered.mock.calls.at(-1)?.[0]?.selectedRoot).toBeUndefined();
      expect(diagnostics.writes).toEqual([
        "[keiko] coding workbench interaction: repository-seed-skipped",
      ]);
      view.unmount();
    }
  });

  // The qualification's shape: a restored window with its own repository never waits for, seeds
  // from, or reports a shell seed, whatever the task-workspace state does.
  it("keeps a stored repository without a seed decision", () => {
    windowRendered.mockClear();
    diagnostics.writes = [];
    const context = contextFixture({ selectedRoot: "/repos/shell", activeBinding: null });
    const view = render(
      <ActiveWorkspaceProvider value={workspaceState({ loading: true })}>
        <CodingWorkbenchWindowHost cfg={{ repositoryPath: "/repos/cfg" }} context={context} />
      </ActiveWorkspaceProvider>,
    );
    expect(windowRendered.mock.calls.at(-1)?.[0]?.selectedRoot).toBe("/repos/cfg");
    view.rerender(
      <ActiveWorkspaceProvider value={workspaceState({})}>
        <CodingWorkbenchWindowHost cfg={{ repositoryPath: "/repos/cfg" }} context={context} />
      </ActiveWorkspaceProvider>,
    );
    expect(windowRendered.mock.calls.at(-1)?.[0]?.selectedRoot).toBe("/repos/cfg");
    expect(diagnostics.writes).toEqual([]);
  });

  // U-3: a window that follows the active workspace ran in repository A while another window (Git)
  // had B selected; the shell's project followed B. Remounting the window after the run (the
  // workspace read can be unreadable then) re-seeded B and the Workbench activated it unasked. The
  // repository a run works in is pinned into the window's own configuration, so no re-seed happens.
  it("keeps the repository a run worked in when the window mounts again against another shell project", () => {
    windowRendered.mockClear();
    const context = contextFixture({ selectedRoot: "/repos/git-window", activeBinding: BOUND });
    let cfg: WindowCfgRecord = {};
    vi.mocked(context.updateCfg).mockImplementation((patch) => {
      cfg = { ...cfg, ...patch };
    });
    const first = render(<CodingWorkbenchWindowHost cfg={cfg} context={context} />);
    expect(windowRendered.mock.calls.at(-1)?.[0]?.selectedRoot).toBeUndefined();

    windowRendered.mock.calls.at(-1)?.[0]?.onPinRepository?.("/repos/bound");
    expect(context.updateCfg).toHaveBeenCalledExactlyOnceWith({
      repositoryPath: "/repos/bound",
      repositoryPinned: true,
    });
    first.unmount();

    // The remount finds no readable binding and the shell on the Git window's repository.
    render(
      <ActiveWorkspaceProvider value={workspaceState({})}>
        <CodingWorkbenchWindowHost cfg={cfg} context={{ ...context, activeBinding: null }} />
      </ActiveWorkspaceProvider>,
    );

    expect(windowRendered.mock.calls.at(-1)?.[0]?.selectedRoot).toBe("/repos/bound");
  });

  // U-3: the shell's seed only ever binds a folder when nothing is active; once a workspace is
  // active the window follows it, so the seed can never trigger an activation of another repository.
  it("follows an active workspace instead of a seed the shell decided earlier", () => {
    windowRendered.mockClear();
    const context = contextFixture({ selectedRoot: "/repos/git-window", activeBinding: null });
    const active = { ...workspaceState({}), activeInstance: { repositoryRoot: "/repos/bound" } };
    const view = render(
      <ActiveWorkspaceProvider value={workspaceState({})}>
        <CodingWorkbenchWindowHost cfg={{}} context={context} />
      </ActiveWorkspaceProvider>,
    );
    expect(windowRendered.mock.calls.at(-1)?.[0]).toMatchObject({
      selectedRoot: "/repos/git-window",
      activationTrigger: "shell-seed",
    });

    view.rerender(
      <ActiveWorkspaceProvider value={active as unknown as ActiveWorkspaceApi}>
        <CodingWorkbenchWindowHost cfg={{}} context={context} />
      </ActiveWorkspaceProvider>,
    );

    expect(windowRendered.mock.calls.at(-1)?.[0]?.selectedRoot).toBeUndefined();
  });

  // Two windows pinned to different repositories would bind their own pin back every time the
  // other one moved the active workspace. A pin is not a selection: it holds only while it is the
  // active repository or none is active.
  it("follows the active workspace instead of binding a pin back after another window moved it", () => {
    windowRendered.mockClear();
    const context = contextFixture();
    const cfg = { repositoryPath: "/repos/a", repositoryPinned: true };
    const withActive = (root: string | null): ActiveWorkspaceApi =>
      ({
        ...workspaceState({}),
        activeInstance: root === null ? null : { repositoryRoot: root },
      }) as unknown as ActiveWorkspaceApi;
    const view = render(
      <ActiveWorkspaceProvider value={withActive("/repos/a")}>
        <CodingWorkbenchWindowHost cfg={cfg} context={context} />
      </ActiveWorkspaceProvider>,
    );
    expect(windowRendered.mock.calls.at(-1)?.[0]?.selectedRoot).toBe("/repos/a");

    view.rerender(
      <ActiveWorkspaceProvider value={withActive("/repos/b")}>
        <CodingWorkbenchWindowHost cfg={cfg} context={context} />
      </ActiveWorkspaceProvider>,
    );
    expect(windowRendered.mock.calls.at(-1)?.[0]?.selectedRoot).toBeUndefined();

    view.rerender(
      <ActiveWorkspaceProvider value={withActive(null)}>
        <CodingWorkbenchWindowHost cfg={cfg} context={context} />
      </ActiveWorkspaceProvider>,
    );
    expect(windowRendered.mock.calls.at(-1)?.[0]?.selectedRoot).toBe("/repos/a");

    // The person's own pick is never overridden by another window's active workspace.
    view.rerender(
      <ActiveWorkspaceProvider value={withActive("/repos/b")}>
        <CodingWorkbenchWindowHost cfg={{ repositoryPath: "/repos/a" }} context={context} />
      </ActiveWorkspaceProvider>,
    );
    expect(windowRendered.mock.calls.at(-1)?.[0]?.selectedRoot).toBe("/repos/a");
  });

  it("names a pinned repository apart from the person's own pick", () => {
    windowRendered.mockClear();
    const context = contextFixture();
    const view = render(
      <CodingWorkbenchWindowHost cfg={{ repositoryPath: "/repos/a" }} context={context} />,
    );
    expect(windowRendered.mock.calls.at(-1)?.[0]?.activationTrigger).toBe("window-selection");

    view.rerender(
      <CodingWorkbenchWindowHost
        cfg={{ repositoryPath: "/repos/a", repositoryPinned: true }}
        context={context}
      />,
    );
    expect(windowRendered.mock.calls.at(-1)?.[0]?.activationTrigger).toBe("window-pinned");

    windowRendered.mock.calls.at(-1)?.[0]?.onSelectRepository?.("/repos/b");
    expect(context.updateCfg).toHaveBeenLastCalledWith(
      expect.objectContaining({ repositoryPath: "/repos/b", repositoryPinned: undefined }),
    );
  });

  it("persists the bound repository through onSelectRepository without a client diagnostic (#A)", () => {
    windowRendered.mockClear();
    diagnostics.writes = [];
    const context = renderHost({});
    const props = windowRendered.mock.calls.at(-1)?.[0];

    props?.onSelectRepository?.("/repos/newly-bound");

    // The one job of the host's callback: write the newly bound root to per-window cfg so a later
    // reopen seeds from it, dropping any branch chosen for the PREVIOUS repository (#E).
    expect(context.updateCfg).toHaveBeenCalledExactlyOnceWith({
      repositoryPath: "/repos/newly-bound",
      targetBranch: undefined,
      targetBranchRoot: undefined,
    });
    // A repository pick is local window state until Start, never a client failure.
    expect(diagnostics.writes).toEqual([]);
  });

  // Removing the window's repository ends its choice: an empty path is never stored (a later run
  // and branch pick would carry "" along as if it named a repository), and the shell's seed that
  // once named the repository must not bring it back.
  it("stores no empty path when the window's repository was removed", () => {
    windowRendered.mockClear();
    const context = renderHost({ repositoryPath: "/repos/removed" });
    act(() => {
      windowRendered.mock.calls.at(-1)?.[0]?.onSelectRepository?.("");
    });
    expect(context.updateCfg).toHaveBeenCalledExactlyOnceWith({
      repositoryPath: undefined,
      targetBranch: undefined,
      targetBranchRoot: undefined,
    });
    const patch = vi.mocked(context.updateCfg).mock.calls[0]?.[0];
    expect(patch).toHaveProperty("repositoryPath", undefined);
  });

  it("does not seed a removed repository again from the shell", () => {
    windowRendered.mockClear();
    const context = contextFixture({ selectedRoot: "/repos/removed" });
    render(<CodingWorkbenchWindowHost cfg={{}} context={context} />);
    expect(windowRendered.mock.calls.at(-1)?.[0]?.selectedRoot).toBe("/repos/removed");
    act(() => {
      windowRendered.mock.calls.at(-1)?.[0]?.onSelectRepository?.("");
    });
    // The shell still names the removed repository: the window shows none.
    expect(windowRendered.mock.calls.at(-1)?.[0]?.selectedRoot).toBeUndefined();
  });

  it("selecting a branch emits no client diagnostic either (#A)", () => {
    diagnostics.writes = [];
    renderHost({ repositoryPath: "/repos/cfg" });
    const props = windowRendered.mock.calls.at(-1)?.[0];

    props?.onSelectBranch?.("feature/x", "/repos/cfg");

    expect(diagnostics.writes).toEqual([]);
  });

  it("stores a selected branch together with the repository it was chosen for (#E)", () => {
    const context = renderHost({ repositoryPath: "/repos/a" });
    const props = windowRendered.mock.calls.at(-1)?.[0];

    props?.onSelectBranch?.("release", "/repos/a");

    expect(context.updateCfg).toHaveBeenCalledExactlyOnceWith({
      targetBranch: "release",
      targetBranchRoot: "/repos/a",
    });
  });

  // #4491: a window that shows the active binding's repository has no root of its own. The pick
  // pins that repository; stored for no repository, `resolvedTargetBranch` dropped it.
  it("pins the shown repository when a window without its own repository chooses a branch", () => {
    windowRendered.mockClear();
    const context = contextFixture({ activeBinding: BOUND });
    const view = render(<CodingWorkbenchWindowHost cfg={{}} context={context} />);
    const props = windowRendered.mock.calls.at(-1)?.[0];

    props?.onSelectBranch?.("fix/elsewhere", "/repos/bound");

    const patch = {
      repositoryPath: "/repos/bound",
      targetBranch: "fix/elsewhere",
      targetBranchRoot: "/repos/bound",
    };
    expect(context.updateCfg).toHaveBeenCalledExactlyOnceWith(patch);
    view.rerender(<CodingWorkbenchWindowHost cfg={patch} context={context} />);
    expect(windowRendered.mock.calls.at(-1)?.[0]?.selectedBranch).toBe("fix/elsewhere");
  });

  it("keeps the target branch selected while its repository stays bound", () => {
    windowRendered.mockClear();
    renderHost({
      repositoryPath: "/repos/a",
      targetBranch: "release",
      targetBranchRoot: "/repos/a",
    });

    expect(windowRendered.mock.calls.at(-1)?.[0]?.selectedBranch).toBe("release");
  });

  // #E: Coding History's `onOpen` (CodingHistoryPanel.tsx) opens this window with a new
  // `repositoryPath` and `historySelection` but no `targetBranch` — the cfg patch merge (owned
  // outside this file) then keeps whatever `targetBranch`/`targetBranchRoot` this window already
  // had. A target branch chosen for repository A must never survive onto repository B.
  it("drops a target branch that belonged to a different repository", () => {
    windowRendered.mockClear();
    const context = contextFixture({});
    const view = render(
      <CodingWorkbenchWindowHost
        cfg={{ repositoryPath: "/repos/a", targetBranch: "release", targetBranchRoot: "/repos/a" }}
        context={context}
      />,
    );
    expect(windowRendered.mock.calls.at(-1)?.[0]?.selectedBranch).toBe("release");

    // Simulates the merged cfg after CodingHistoryPanel's onOpen changes only repositoryPath and
    // historySelection: the stale targetBranch/targetBranchRoot from repo A ride along untouched.
    view.rerender(
      <CodingWorkbenchWindowHost
        cfg={{
          repositoryPath: "/repos/b",
          historySelection: "task-1",
          targetBranch: "release",
          targetBranchRoot: "/repos/a",
        }}
        context={context}
      />,
    );

    const after = windowRendered.mock.calls.at(-1)?.[0];
    expect(after?.selectedRoot).toBe("/repos/b");
    expect(after?.selectedBranch).toBeUndefined();
  });

  it("keeps the run the window left with New task in its own configuration (#4491)", () => {
    windowRendered.mockClear();
    const context = renderHost({ repositoryPath: "/repos/a", leftRunId: "run-7" });
    const props = windowRendered.mock.calls.at(-1)?.[0];
    expect(props?.leftRun).toBe("run-7");
    props?.onLeftRun?.("run-8");
    expect(context.updateCfg).toHaveBeenCalledWith({ leftRunId: "run-8" });
  });

  it("saves a held new worktree in the window and hands it back after a reload (N153)", () => {
    windowRendered.mockClear();
    const context = renderHost({ repositoryPath: "/repos/a", pendingTaskPlace: "held-7" });
    const props = windowRendered.mock.calls.at(-1)?.[0];
    expect(props?.savedNewPlace).toBe("held-7");
    props?.onSaveNewPlace?.("held-8");
    expect(context.updateCfg).toHaveBeenCalledWith({ pendingTaskPlace: "held-8" });
  });

  it("keeps the previous local binding and its registration when answering the New task hold", () => {
    const alias = "/repos/link";
    const root = "/repos/checkout";
    const { instance } = folderSelectionViewFixture(root, "ws-local", "studio-operator");
    const context = renderHost({
      repositoryPath: alias,
      repositoryAliasBinding: [alias, root],
      executionLocation: "worktree",
      executionLocationRoot: alias,
      targetBranch: "release",
      targetBranchRoot: alias,
      workPlacesRecorded: true,
      followedWorktreeRoots: [alias],
      openWorkRoots: [],
    });
    act(() =>
      windowRendered.mock.lastCall?.[0].onKeepPreviousPlace?.({
        ...instance,
        workspaceKind: "git",
        baseBranch: "main",
        taskBranch: "task-local",
      }),
    );
    expect(context.updateCfg).toHaveBeenLastCalledWith(
      expect.objectContaining({
        repositoryPath: alias,
        repositoryAliasBinding: [alias, root],
        executionLocation: "local",
        executionLocationRoot: root,
        targetBranch: "task-local",
        targetBranchRoot: root,
        localWorkRoots: [root],
        followedWorktreeRoots: [],
      }),
    );
  });

  it("keeps where the window worked, by repository", () => {
    windowRendered.mockClear();
    const context = renderHost({
      repositoryPath: "/repos/a",
      workPlacesRecorded: true,
      followedWorktreeRoots: ["/repos/a", "/repos/b"],
      localWorkRoots: ["/repos/c"],
      openWorkRoots: ["/repos/d"],
    });
    const props = windowRendered.mock.calls.at(-1)?.[0];
    expect(props?.workPlaces).toEqual({
      complete: true,
      worktreeRoots: ["/repos/a", "/repos/b"],
      localRoots: ["/repos/c"],
      openRoots: ["/repos/d"],
    });
    props?.onRecordWorkPlace?.({
      complete: false,
      worktreeRoots: ["/repos/c"],
      localRoots: [],
      openRoots: [],
    });
    expect(context.updateCfg).toHaveBeenLastCalledWith({
      workPlacesRecorded: undefined,
      followedWorktreeRoots: ["/repos/c"],
      localWorkRoots: [],
      openWorkRoots: [],
    });
  });

  // #4931: the server knew of a worktree this window did not. A saved Local would be refused again.
  it.each([
    ["/repos/a", { executionLocation: undefined, executionLocationRoot: undefined }],
    ["/repos/b", {}],
  ])("asks where to work after the server refused the own folder of %s", (root, choice) => {
    const context = renderHost({
      repositoryPath: "/repos/a",
      workPlacesRecorded: true,
      openWorkRoots: [],
      followedWorktreeRoots: [],
      localWorkRoots: ["/repos/a", "/repos/b"],
      executionLocation: "local",
      executionLocationRoot: "/repos/a",
    });
    windowRendered.mock.calls.at(-1)?.[0].onPlaceRefused?.(root, "local");
    // Strict: a key that clears the saved choice differs from one that is not sent.
    expect(vi.mocked(context.updateCfg).mock.lastCall?.[0]).toStrictEqual({
      workPlacesRecorded: true,
      followedWorktreeRoots: [],
      localWorkRoots: ["/repos/a", "/repos/b"].filter((entry) => entry !== root),
      openWorkRoots: [root],
      ...choice,
    });
  });

  it("remembers that the worktree is gone and keeps the person's choice of a worktree", () => {
    const context = renderHost({
      repositoryPath: "/repos/a",
      workPlacesRecorded: true,
      openWorkRoots: [],
      followedWorktreeRoots: ["/repos/a"],
      localWorkRoots: [],
      executionLocation: "worktree",
      executionLocationRoot: "/repos/a",
    });
    windowRendered.mock.calls.at(-1)?.[0].onPlaceRefused?.("/repos/a", "worktree");
    expect(vi.mocked(context.updateCfg).mock.lastCall?.[0]).toStrictEqual({
      workPlacesRecorded: true,
      followedWorktreeRoots: ["/repos/a"],
      localWorkRoots: [],
      openWorkRoots: ["/repos/a"],
    });
  });

  // Without it the window lost its repository with the worktree, and took the shell's folder for
  // its own after a reload (#4931).
  describe("a window that follows a worktree", () => {
    const instance = (root: string, executionLocation: "local" | "worktree"): object => ({
      workspaceId: `${executionLocation}:${root}`,
      repositoryRoot: root,
      executionLocation,
    });
    function mounted(
      saved: WindowCfgRecord,
      shell: Partial<WindowRenderContext> = {},
    ): {
      readonly show: (active: object | null) => void;
      readonly cfg: () => WindowCfgRecord;
      readonly props: () => WindowProps | undefined;
    } {
      windowRendered.mockClear();
      let cfg = saved;
      let active: object | null = null;
      const context = { ...contextFixture(), ...shell };
      const tree = (): ReactElement => (
        <ActiveWorkspaceProvider
          value={{ ...workspaceState({}), activeInstance: active } as unknown as ActiveWorkspaceApi}
        >
          <CodingWorkbenchWindowHost cfg={cfg} context={context} />
        </ActiveWorkspaceProvider>
      );
      vi.mocked(context.updateCfg).mockImplementation((patch, accepts) => {
        if (accepts?.(cfg) !== false) cfg = { ...cfg, ...patch };
      });
      const view = render(tree());
      return {
        show: (next): void => {
          active = next;
          view.rerender(tree());
          view.rerender(tree());
        },
        cfg: () => cfg,
        props: () => windowRendered.mock.calls.at(-1)?.[0],
      };
    }

    // The repository was kept only when the list of worktrees changed, so the way back to A left B
    // pinned: once A's worktree was gone, B's own folder opened unasked.
    it("keeps the repository of the worktree it shows, also on the way back to it", () => {
      const view = mounted({});
      view.show(instance("/repos/a", "worktree"));
      expect(view.cfg()).toMatchObject({ repositoryPath: "/repos/a", repositoryPinned: true });
      view.show(instance("/repos/b", "worktree"));
      expect(view.cfg()).toMatchObject({ repositoryPath: "/repos/b" });
      view.show(instance("/repos/b", "local"));
      view.show(instance("/repos/a", "worktree"));
      view.show(null);
      expect(view.cfg()).toMatchObject({ repositoryPath: "/repos/a", repositoryPinned: true });
      expect(view.props()?.selectedRoot).toBe("/repos/a");
    });

    // While a run is active the window itself remembers nothing; the pin alone would then open that
    // repository's own folder once its worktree is gone.
    it("remembers the worktree together with its repository", () => {
      const view = mounted({ followedWorktreeRoots: ["/repos/a"] });
      view.show(instance("/repos/b", "worktree"));
      expect(view.cfg().followedWorktreeRoots).toEqual(["/repos/b", "/repos/a"]);
    });

    // The pin alone would lead back to the branch's own worktree instead of this one.
    it("remembers which worktree it was, and forgets it once the server says it is gone", () => {
      const view = mounted({});
      const remembered = (): unknown => view.props()?.workPlaces?.worktreeTasks;
      const worktree = { root: "/repos/a", taskId: "PROJ-7 fix", baseBranch: "main" };
      view.show({ ...instance("/repos/a", "worktree"), taskId: "PROJ-7 fix", baseBranch: "main" });
      expect(remembered()).toEqual([worktree]);
      view.props()?.onSelectLocation?.("local");
      view.show(null);
      expect(remembered()).toEqual([worktree]);
      view.props()?.onPlaceRefused?.("/repos/a", "worktree");
      view.show(null);
      expect(remembered()).toEqual([]);
    });

    // The absence of a record says nothing, also after the person picked other repositories.
    it("never takes a layout without a record for a new window", () => {
      const view = mounted({ repositoryPath: "/repos/a", repositoryPinned: true });
      expect(view.props()?.workPlaces?.complete).toBe(false);
      view.props()?.onSelectRepository?.("/repos/b");
      view.props()?.onSelectRepository?.("/repos/a");
      view.show(null);
      expect(view.props()?.workPlaces).toEqual({
        complete: false,
        worktreeRoots: [],
        localRoots: [],
        openRoots: [],
      });
    });

    it("leaves the person's own pick and a checkout in place alone", () => {
      const picked = mounted({ repositoryPath: "/repos/a" });
      picked.show(instance("/repos/b", "worktree"));
      expect(picked.cfg()).toEqual({ repositoryPath: "/repos/a" });
      const following = mounted({});
      following.show(instance("/repos/b", "local"));
      expect(following.cfg()).toEqual({});
    });

    it("does not bring back a repository the person removed", () => {
      const view = mounted({});
      view.show(instance("/repos/a", "worktree"));
      view.props()?.onSelectRepository?.("");
      view.show(instance("/repos/a", "worktree"));
      expect(view.cfg().repositoryPath).toBeUndefined();
      view.show(instance("/repos/b", "worktree"));
      expect(view.cfg().repositoryPath).toBe("/repos/b");
    });

    // "Local" was chosen for A. Carried to B it would open B's own folder once its worktree is gone.
    it.each([
      ["stored with its repository", { repositoryPinned: true, executionLocationRoot: "/repos/a" }],
      ["from a layout saved before", {}],
    ])("does not carry a place to work over to another repository: %s", (_what, saved) => {
      const view = mounted({
        repositoryPath: "/repos/a",
        executionLocation: "local",
        ...saved,
      });
      expect(view.props()?.selectedLocation).toBe("local");
      view.props()?.onPinRepository?.("/repos/a");
      view.show(instance("/repos/b", "local"));
      expect(view.props()?.selectedLocation).toBeUndefined();
      view.show(instance("/repos/b", "worktree"));
      expect(view.props()?.selectedLocation).toBeUndefined();
      view.show(null);
      expect(view.props()?.selectedRoot).toBe("/repos/b");
      expect(view.props()?.selectedLocation).toBeUndefined();
    });

    // 1.7.2 stored the choice alone. Dropped, the next run would work in the person's own folder.
    it("keeps an older worktree choice with the workspace it follows, but not Local", () => {
      const worktree = mounted({ executionLocation: "worktree" });
      worktree.show(instance("/repos/b", "local"));
      expect(worktree.props()?.selectedLocation).toBe("worktree");
      const local = mounted({ executionLocation: "local" });
      local.show(instance("/repos/b", "worktree"));
      expect(local.props()?.selectedLocation).toBeUndefined();
    });

    // The window followed a project whose worktree is gone. What it shows now is the folder Keiko was
    // started from, and "Worktree" was never chosen for that one.
    it("does not carry an older worktree choice into the folder Keiko was started from", () => {
      const older = mounted({ executionLocation: "worktree" }, { selectedRoot: "/started/here" });
      older.show(null);
      expect(older.props()?.selectedRoot).toBe("/started/here");
      expect(older.props()?.selectedLocation).toBeUndefined();
    });

    it("does not turn an older Local into a choice when a branch is picked", () => {
      const view = mounted({ executionLocation: "local" });
      view.show(instance("/repos/a", "worktree"));
      view.props()?.onSelectBranch?.("release", "/repos/a");
      view.show(null);
      expect(view.props()?.selectedRoot).toBe("/repos/a");
      expect(view.props()?.selectedLocation).toBeUndefined();
    });

    it("asks once: a chosen Local is remembered through a visit to another repository", () => {
      const view = mounted({ repositoryPath: "/repos/a", followedWorktreeRoots: ["/repos/a"] });
      view.show(null);
      view.props()?.onSelectLocation?.("local");
      view.props()?.onSelectRepository?.("/repos/b");
      view.show(null);
      view.props()?.onSelectRepository?.("/repos/a");
      view.show(null);
      expect(view.props()?.selectedLocation).toBeUndefined();
      expect(view.props()?.workPlaces).toMatchObject({
        worktreeRoots: [],
        localRoots: ["/repos/a"],
      });
    });

    it("stores a place to work with the repository on screen", () => {
      const view = mounted({});
      view.show(instance("/repos/a", "local"));
      view.props()?.onSelectLocation?.("local");
      expect(view.cfg()).toEqual({
        executionLocation: "local",
        executionLocationRoot: "/repos/a",
        followedWorktreeRoots: [],
        localWorkRoots: ["/repos/a"],
        openWorkRoots: [],
      });
      view.props()?.onPinRepository?.("/repos/a");
      view.show(instance("/repos/a", "local"));
      expect(view.props()?.selectedLocation).toBe("local");
    });
  });

  it.each([
    ["a new window", true],
    ["an older window", undefined],
  ])("clears location and branch for a history selection: %s", (_window, mark) => {
    windowRendered.mockClear();
    const context = renderHost({
      workPlacesRecorded: mark,
      openWorkRoots: [],
      followedWorktreeRoots: [],
      repositoryPath: "/repos/a",
      targetBranch: "main",
      targetBranchRoot: "/repos/a",
      executionLocation: "local",
      historySelection: "managed-task",
    });
    const props = windowRendered.mock.calls.at(-1)?.[0];
    expect(props?.selectedLocation).toBeUndefined();
    expect(props?.selectedBranch).toBeUndefined();
    props?.onHistorySelectionHandled?.();
    // The task worked somewhere before: unless its workspace opens with it, the window asks.
    expect(context.updateCfg).toHaveBeenCalledWith({
      historySelection: undefined,
      workPlacesRecorded: mark,
      followedWorktreeRoots: [],
      localWorkRoots: [],
      openWorkRoots: ["/repos/a"],
      executionLocation: undefined,
      targetBranch: undefined,
      targetBranchRoot: undefined,
    });
  });

  it("hands a Chat answer to the window and clears the seed only for its owner", () => {
    windowRendered.mockClear();
    const owner = { taskSeed: "Rename the helper", taskSeedId: "seed:1" };
    const context = renderHost(owner);
    const props = windowRendered.mock.calls.at(-1)?.[0];
    expect(props?.taskSeed).toEqual({ id: "seed:1", text: "Rename the helper" });
    props?.onTaskSeedHandled?.();
    expect(context.updateCfg).toHaveBeenCalledExactlyOnceWith(
      { taskSeed: undefined, taskSeedId: undefined, taskSeedReference: undefined },
      expect.any(Function),
    );
    const accepts = vi.mocked(context.updateCfg).mock.calls[0]?.[1];
    expect(accepts?.({ ...owner, repositoryPath: "/repos/current" })).toBe(true);
    expect(accepts?.({ ...owner, taskSeed: "Review the service", taskSeedId: "seed:2" })).toBe(
      false,
    );
  });

  it("passes no task seed for a missing, empty or unidentified seed", () => {
    for (const cfg of [{}, { taskSeed: "", taskSeedId: "seed:2" }, { taskSeed: "text" }]) {
      windowRendered.mockClear();
      renderHost(cfg);
      expect(windowRendered.mock.calls.at(-1)?.[0]?.taskSeed).toBeUndefined();
    }
  });

  it("routes onOpenGit through openWindow with the derived Git target", () => {
    windowRendered.mockClear();
    const context = renderHost({});
    const props = windowRendered.mock.calls.at(-1)?.[0];

    props?.onOpenGit?.({ root: "/repos/x", binding: "repository" });

    expect(context.openWindow).toHaveBeenCalledWith("governedGit", {
      projectPath: "/repos/x",
      rootBinding: "coding-repository",
    });
  });

  it("opens the governed pull request window when a description review is requested", () => {
    windowRendered.mockClear();
    const context = renderHost({});
    const props = windowRendered.mock.calls.at(-1)?.[0];

    props?.onOpenGit?.({
      root: "/repos/y",
      binding: "task-workspace",
      descriptionReview: {
        ownerAndRepo: "owner/repo",
        prNumber: 42,
        proposalId: "proposal-1",
        snapshotDigest: "d".repeat(64),
      },
    });

    expect(context.openWindow).toHaveBeenCalledWith("governedPullRequest", {
      projectPath: "/repos/y",
      descriptionOwnerAndRepo: "owner/repo",
      descriptionPrNumber: 42,
      descriptionProposalId: "proposal-1",
      descriptionSnapshotDigest: "d".repeat(64),
    });
  });

  describe("repository source report (#4068)", () => {
    const binding: WorkspaceBinding = {
      schemaVersion: "1",
      workspaceId: "ws-bound",
      taskId: "task-bound",
      activeRoot: "/repos/bound",
      boundSurfaces: [],
      gitDeliveryRoot: "/repos/bound",
      editorProjectRoot: "/repos/bound",
    };

    it.each([
      ["window", { repositoryPath: "/repos/cfg" }, { selectedRoot: "/repos/shared" }],
      ["shell", {}, { selectedRoot: "/repos/shared" }],
      ["none", {}, { selectedRoot: "/repos/shared", activeBinding: binding }],
    ] as const)("reports %s once when the window mounts", (source, cfg, overrides) => {
      repositoryResolved.mockClear();
      renderHost(cfg, overrides);
      expect(repositoryResolved.mock.calls).toEqual([[source]]);
    });

    it("waits for the shell's folder and then reports once, not for later changes", () => {
      repositoryResolved.mockClear();
      const context = contextFixture({ selectedRoot: null });
      const view = render(<CodingWorkbenchWindowHost cfg={{}} context={context} />);
      expect(repositoryResolved).not.toHaveBeenCalled();

      view.rerender(
        <CodingWorkbenchWindowHost cfg={{}} context={{ ...context, selectedRoot: "/repos/a" }} />,
      );
      view.rerender(
        <CodingWorkbenchWindowHost
          cfg={{ repositoryPath: "/repos/picked" }}
          context={{ ...context, selectedRoot: "/repos/b" }}
        />,
      );

      expect(repositoryResolved.mock.calls).toEqual([["shell"]]);
    });

    it("reports nothing for a repository the person picks", () => {
      repositoryResolved.mockClear();
      renderHost({ repositoryPath: "/repos/cfg" });
      windowRendered.mock.calls.at(-1)?.[0]?.onSelectRepository?.("/repos/newly-bound");
      expect(repositoryResolved.mock.calls).toEqual([["window"]]);
    });
  });
});
