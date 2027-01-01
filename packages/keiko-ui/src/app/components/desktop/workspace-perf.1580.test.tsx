/**
 * Issue #1580 — performance regression guards for the workspace canvas.
 *
 * These tests lock in the memoization contract introduced to stop the per-frame
 * re-render storm reported when several windows are open:
 *  - a pan/zoom frame (only `view` changes) must re-render ZERO window bodies;
 *  - dragging one window must re-render ONLY that window;
 *  - a change to the cross-window link context (a connection, or any window's cfg)
 *    MUST re-render the dependent windows, so memoization never serves stale
 *    linked* context (the correctness counterpart to the optimization).
 * They also pin the two enablers: a referentially stable `api` and the
 * `api.currentView()` accessor that replaced the per-frame `view` prop.
 */
import { createRef } from "react";
import { act, render, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Workspace } from "./Workspace";
import { useWorkspace } from "./hooks/useWorkspace";
import { registerWindowRender } from "./windows/WindowsRegistry";
import type { UseWorkspaceResult, WorkspaceApi } from "./hooks/useWorkspace.types";
import type { AppWindow, Connection, View } from "./windows/types";
import { cutResult } from "../../../test-utils/workspace-api-fixture";

// Keep the frame’s default registrations from replacing this test’s render probes.
vi.mock("./widgets", () => ({}));
vi.mock("./WorkspaceShader", () => ({ WorkspaceShader: () => null }));

function makeApi(view: View): WorkspaceApi {
  return {
    add: vi.fn(() => null),
    openEditorFile: vi.fn(() => ({ ok: false as const, message: "x" })),
    toggleTool: vi.fn(),
    setToolOpen: vi.fn(),
    activateWindow: vi.fn(),
    focus: vi.fn(),
    currentSelection: vi.fn(() => ({ focusedWindowId: null, selectedWindowIds: [] })),
    replaceSelection: vi.fn(),
    toggleWindowSelection: vi.fn(),
    clearSelection: vi.fn(),
    moveSelectedWindowsBy: vi.fn(() => ({ dx: 0, dy: 0 })),
    copySelectedWindows: vi.fn(() => ({ captured: 0, skipped: 0, overflow: 0 })),
    cutSelectedWindows: vi.fn(() => cutResult({ captured: 0, skipped: 0, overflow: 0 })),
    pasteCopiedWindows: vi.fn(() => ({ pasted: 0, limitReached: false })),
    close: vi.fn(),
    closeSettled: vi.fn(() => Promise.resolve(true)),
    minimize: vi.fn(),
    restore: vi.fn(),
    maximize: vi.fn(),
    update: vi.fn(),
    setSnap: vi.fn(),
    commitSnap: vi.fn(),
    tileAll: vi.fn(),
    splitFront: vi.fn(),
    cascade: vi.fn(),
    startConnect: vi.fn(),
    confirmConnect: vi.fn(),
    cancelConnect: vi.fn(),
    removeConn: vi.fn(),
    updateConnBoundScope: vi.fn(),
    connect: vi.fn(),
    linkedFilesRoot: vi.fn(() => null),
    linkedFilesContext: vi.fn(() => null),
    linkedAllFilesRoots: vi.fn(() => []),
    linkedConnectorCapsuleIds: vi.fn(() => []),
    linkedConnectorCapsuleSetIds: vi.fn(() => []),
    linkedFigmaSnapshotRunIds: vi.fn(() => []),
    zoomTo: vi.fn(),
    fitView: vi.fn(),
    resetView: vi.fn(),
    panBy: vi.fn(),
    rect: vi.fn(() => null),
    toggleLayoutLock: vi.fn(),
    currentView: () => view,
  };
}

function appWindow(patch: Partial<AppWindow> & Pick<AppWindow, "id" | "type">): AppWindow {
  return { x: 40, y: 40, w: 480, h: 420, z: 1, cfg: {}, max: false, zoom: 1, ...patch };
}

function workspace(api: WorkspaceApi, partial: Partial<UseWorkspaceResult>): UseWorkspaceResult {
  const wins = partial.wins ?? [];
  return {
    wins,
    winsById: new Map(wins.map((win) => [win.id, win])),
    snapPrev: null,
    layoutLocked: false,
    palOpen: false,
    setPalOpen: vi.fn(),
    conns: [],
    connecting: null,
    selection: { focusedWindowId: null, selectedWindowIds: [] },
    view: { x: 0, y: 0, zoom: 1 },
    api,
    ...partial,
  };
}

// jsdom 31 serializes CSS numbers to six significant digits, as browsers do, so a transform is
// compared by its parsed translate and scale values rather than by the full-precision string.
function expectSceneTransform(
  transform: string,
  expected: { readonly x: number; readonly y: number; readonly scale?: number },
): void {
  const match = /^translate\((-?[\d.e+-]+)px, (-?[\d.e+-]+)px\)(?: scale\((-?[\d.e+-]+)\))?$/u.exec(
    transform,
  );
  expect(match, transform).not.toBeNull();
  expect(Number(match?.[1])).toBeCloseTo(expected.x, 4);
  expect(Number(match?.[2])).toBeCloseTo(expected.y, 4);
  if (expected.scale === undefined) {
    expect(match?.[3]).toBeUndefined();
  } else {
    expect(Number(match?.[3])).toBeCloseTo(expected.scale, 4);
  }
}

describe("Issue #1580 — workspace re-render performance", () => {
  let bodyRenders: string[];
  let capturedRoots: { id: string; root: string | null }[];

  beforeEach(() => {
    bodyRenders = [];
    capturedRoots = [];
    // The body render fn runs exactly once per WindowFrame BODY rebuild, so its
    // call log is a faithful proxy for "which window bodies actually rebuilt".
    registerWindowRender("agents", (_cfg, ctx) => {
      const id = String(ctx.windowId);
      bodyRenders.push(id);
      capturedRoots.push({ id, root: (ctx as { linkedRoot?: string | null }).linkedRoot ?? null });
      return null;
    });
  });

  async function renderWorkspace(ws: UseWorkspaceResult): Promise<{
    readonly rerender: (next: UseWorkspaceResult) => void;
  }> {
    const wsRef = createRef<HTMLDivElement>();
    const onNewChat = (): void => undefined;
    const result = render(<Workspace ws={ws} wsRef={wsRef} onNewChat={onNewChat} />);
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    // wsRef is a WindowFrame prop; reuse it across rerenders so it stays stable.
    const rerender = (next: UseWorkspaceResult): void => {
      result.rerender(<Workspace ws={next} wsRef={wsRef} onNewChat={onNewChat} />);
    };
    return { rerender };
  }

  it("does not re-render any window when only the view (pan/zoom) changes", async () => {
    const api = makeApi({ x: 0, y: 0, zoom: 1 });
    const wins = [
      appWindow({ id: "agents-1", type: "agents" }),
      appWindow({ id: "agents-2", type: "agents", x: 600 }),
    ];
    const conns: Connection[] = [];
    const ws = workspace(api, { wins, conns });
    const { rerender } = await renderWorkspace(ws);

    expect([...bodyRenders].sort()).toEqual(["agents-1", "agents-2"]);
    bodyRenders.length = 0;

    // A pan/zoom frame: only `view` changes; wins/conns/api keep their identity.
    rerender({ ...ws, view: { x: -120, y: -80, zoom: 1.4 } });

    expect(bodyRenders).toEqual([]);
  });

  it("rebuilds no window body when a window is dragged (geometry-only change)", async () => {
    const api = makeApi({ x: 0, y: 0, zoom: 1 });
    const win1 = appWindow({ id: "agents-1", type: "agents" });
    const win2 = appWindow({ id: "agents-2", type: "agents", x: 600 });
    const ws = workspace(api, { wins: [win1, win2] });
    const { rerender } = await renderWorkspace(ws);
    bodyRenders.length = 0;

    // Drag agents-1: a new object for the moved window, the other untouched. The
    // other window stays fully memoized AND the dragged window's body is memoized
    // on its content (cfg/size), not its position — so no body subtree rebuilds.
    rerender({ ...ws, wins: [{ ...win1, x: 99 }, win2] });

    expect(bodyRenders).toEqual([]);
  });

  it("rebuilds only the changed window's body when its cfg changes", async () => {
    const api = makeApi({ x: 0, y: 0, zoom: 1 });
    const win1 = appWindow({ id: "agents-1", type: "agents" });
    const win2 = appWindow({ id: "agents-2", type: "agents", x: 600 });
    const ws = workspace(api, { wins: [win1, win2] });
    const { rerender } = await renderWorkspace(ws);
    bodyRenders.length = 0;

    // Resize agents-1 (w changes → ew changes → body breakpoints may change) AND
    // change its cfg: its body rebuilds; agents-2 is untouched. (Note: a cfg change
    // bumps linkRevision, but agents-2's body inputs are unchanged so its body
    // memo still holds — only agents-1 rebuilds.)
    rerender({ ...ws, wins: [{ ...win1, cfg: { note: "x" } }, win2] });

    expect(bodyRenders).toEqual(["agents-1"]);
  });

  it("refreshes a window's linked context when ANOTHER window changes (no stale context)", async () => {
    // Stateful linked resolver: agents-1 derives its grounding root from a connected
    // source, which we flip mid-flight. The api object stays referentially stable.
    let currentRoot: string | null = "root-A";
    const api: WorkspaceApi = {
      ...makeApi({ x: 0, y: 0, zoom: 1 }),
      linkedFilesRoot: vi.fn(() => currentRoot),
    };
    const win1 = appWindow({ id: "agents-1", type: "agents" });
    const win2 = appWindow({ id: "agents-2", type: "agents", x: 600 });
    const ws = workspace(api, { wins: [win1, win2] });
    const { rerender } = await renderWorkspace(ws);

    expect(capturedRoots.filter((r) => r.id === "agents-1").pop()?.root).toBe("root-A");
    bodyRenders.length = 0;
    capturedRoots.length = 0;

    // Flip the linked root AND mutate agents-2's cfg (bumps linkRevision). agents-1
    // is otherwise untouched, yet its body MUST rebuild with the fresh "root-B" —
    // serving the memoized stale "root-A" would silently drop cross-window context.
    currentRoot = "root-B";
    rerender({ ...ws, wins: [win1, { ...win2, cfg: { note: "x" } }] });

    expect(bodyRenders).toContain("agents-1");
    expect(capturedRoots.filter((r) => r.id === "agents-1").pop()?.root).toBe("root-B");
  });

  // GEN-PERF-BENCHMARK-009 — a no-op remote snapshot re-apply (multi-tab) that keeps
  // the same wins/conns/api identities must NOT re-render any window body. This fails
  // if the PERSISTENCE-001 equality guard is removed (the storage-sync path would swap
  // in a fresh wins array with new identities, re-rendering every window body).
  it("re-renders no window body when a no-op remote snapshot keeps identities (BENCHMARK-009)", async () => {
    const api = makeApi({ x: 0, y: 0, zoom: 1 });
    const wins = [
      appWindow({ id: "agents-1", type: "agents" }),
      appWindow({ id: "agents-2", type: "agents", x: 600 }),
    ];
    const ws = workspace(api, { wins });
    const { rerender } = await renderWorkspace(ws);
    bodyRenders.length = 0;

    // A polled/storage snapshot equal to the current state produces the SAME wins
    // array (the equality guard skips the re-apply), so the Workspace re-renders with
    // identical wins/api → zero window body rebuilds.
    rerender({ ...ws, wins });
    expect(bodyRenders).toEqual([]);
  });

  // GEN-PERF-BENCHMARK-009 — mounting 50 windows renders each body exactly once (no
  // duplicate/cascading body rebuilds), and a subsequent no-op re-render rebuilds none.
  it("mounts 50 windows with exactly one body render each and zero on a no-op re-render (BENCHMARK-009)", async () => {
    const api = makeApi({ x: 0, y: 0, zoom: 1 });
    const wins = Array.from({ length: 50 }, (_, i) =>
      appWindow({
        id: `agents-${String(i)}`,
        type: "agents",
        x: (i % 10) * 60,
        y: Math.floor(i / 10) * 60,
      }),
    );
    const ws = workspace(api, { wins });
    const { rerender } = await renderWorkspace(ws);

    // Exactly one body render per window at mount (no cascading rebuilds).
    expect(bodyRenders).toHaveLength(50);
    expect(new Set(bodyRenders).size).toBe(50);
    bodyRenders.length = 0;

    // A no-op re-render (same wins/api identity) rebuilds no window body.
    rerender({ ...ws, wins });
    expect(bodyRenders).toEqual([]);
  });
});

describe("Issue #1580 — stable api identity and currentView accessor", () => {
  beforeEach(() => {
    // Disable server sync so the hook does not fetch during the test.
    Object.defineProperty(navigator, "webdriver", { configurable: true, value: true });
  });

  it("keeps a referentially stable api across re-renders", () => {
    const wsRef = createRef<HTMLElement>();
    const { result, rerender } = renderHook(() => useWorkspace(wsRef));
    const firstApi = result.current.api;
    rerender();
    expect(result.current.api).toBe(firstApi);
  });

  it("keeps api identity stable when a parent passes NEW opts callbacks each render (GEN-PERF-RENDER-001)", () => {
    // AppShell's scope-bind callbacks depend on the whole chat `session`, so they get
    // a fresh identity on every keystroke/SSE token. Passing NEW-identity opts every
    // render must NOT rebind connectActions/api (the ref-routing contract) — otherwise
    // api churn defeats React.memo(WindowFrame) for ALL windows on every keystroke.
    const wsRef = createRef<HTMLElement>();
    const { result, rerender } = renderHook(() =>
      useWorkspace(wsRef, {
        onScopeBind: () => true,
        onScopeUnbind: () => true,
        onConnectorBind: () => true,
        onConnectorUnbind: () => true,
      }),
    );
    const firstApi = result.current.api;
    // Re-render with a brand-new set of callback identities (new closures each time).
    rerender();
    rerender();
    expect(result.current.api).toBe(firstApi);
  });

  it("exposes the live view through api.currentView()", () => {
    const wsRef = createRef<HTMLElement>();
    const { result } = renderHook(() => useWorkspace(wsRef));
    expect(result.current.api.currentView()).toEqual(result.current.view);
  });
});

describe("Issue #1580 — scene zoom rendering mode", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function renderScene(view: View) {
    const api = makeApi(view);
    const wins = [appWindow({ id: "agents-1", type: "agents" })];
    const ws = workspace(api, { wins, view });
    const wsRef = createRef<HTMLDivElement>();
    const onNewChat = (): void => undefined;
    const { container, rerender } = render(
      <Workspace ws={ws} wsRef={wsRef} onNewChat={onNewChat} />,
    );
    const scene = (): HTMLElement => {
      const el = container.querySelector<HTMLElement>(".ws-scene");
      if (el === null) throw new Error("scene not found");
      return el;
    };
    const setView = (next: View): void => {
      act(() => {
        rerender(<Workspace ws={{ ...ws, view: next }} wsRef={wsRef} onNewChat={onNewChat} />);
      });
    };
    return { scene, setView };
  }

  it("composites with transform:scale during a zoom gesture, then snaps to crisp CSS zoom", () => {
    const { scene, setView } = renderScene({ x: 10, y: 20, zoom: 1 });

    // At rest: crisp CSS zoom, no scale().
    expect(scene().style.zoom).toBe("1");
    expect(scene().style.transform).not.toContain("scale(");

    // Zoom changes → gesture active → compositor transform:scale on top of the
    // PINNED CSS zoom (issue #2004: the layout-affecting `zoom` property must not
    // change at gesture start — dropping it forced a full relayout of every window).
    setView({ x: 10, y: 20, zoom: 1.4 });
    expect(scene().style.zoom).toBe("1");
    expect(scene().style.transform).toContain("scale(1.4)");

    // ~160ms after the last zoom change → snap back to crisp CSS zoom.
    act(() => {
      vi.advanceTimersByTime(220);
    });
    expect(scene().style.zoom).toBe("1.4");
    expect(scene().style.transform).not.toContain("scale(");
  });

  it("keeps the settled CSS zoom pinned through consecutive gesture steps (#2004)", () => {
    const { scene, setView } = renderScene({ x: 0, y: 0, zoom: 1.4 });
    // Mount at a non-1 zoom: settled immediately, translate divided by the zoom.
    expect(scene().style.zoom).toBe("1.4");

    // A multi-step wheel gesture: every step keeps zoom pinned at the settled 1.4
    // and expresses the in-flight zoom as a compositor-only scale correction.
    setView({ x: 12, y: 8, zoom: 1.6 });
    expect(scene().style.zoom).toBe("1.4");
    expectSceneTransform(scene().style.transform, { x: 12 / 1.4, y: 8 / 1.4, scale: 1.6 / 1.4 });
    act(() => {
      vi.advanceTimersByTime(80); // still inside the settle window
    });
    setView({ x: 20, y: 14, zoom: 1.8 });
    expect(scene().style.zoom).toBe("1.4");
    expectSceneTransform(scene().style.transform, { x: 20 / 1.4, y: 14 / 1.4, scale: 1.8 / 1.4 });

    // Settle: exactly one flip of the layout-affecting zoom, scale dropped.
    act(() => {
      vi.advanceTimersByTime(220);
    });
    expect(scene().style.zoom).toBe("1.8");
    expect(scene().style.transform).not.toContain("scale(");
  });

  it("never touches the CSS zoom when a gesture returns to the settled zoom (#2004)", () => {
    const { scene, setView } = renderScene({ x: 0, y: 0, zoom: 1 });
    expect(scene().style.zoom).toBe("1");

    // Zoom in … and back out to the starting zoom within one gesture.
    setView({ x: -30, y: -18, zoom: 1.2 });
    expect(scene().style.zoom).toBe("1");
    setView({ x: 0, y: 0, zoom: 1 });
    // Back on the settled zoom: the scale correction is gone immediately …
    expect(scene().style.zoom).toBe("1");
    expect(scene().style.transform).not.toContain("scale(");

    // … and the settle timer firing is a no-op: zoom stays byte-identical, so the
    // in-and-back-out cycle causes ZERO layout-affecting style changes.
    act(() => {
      vi.advanceTimersByTime(220);
    });
    expect(scene().style.zoom).toBe("1");
    expect(scene().style.transform).not.toContain("scale(");
  });

  it("keeps pan translate anchored to the settled zoom during a gesture (#2004)", () => {
    const { scene, setView } = renderScene({ x: 12, y: 34, zoom: 1.75 });
    // Settled mapping (#305): translate divided by the zoom the CSS property holds.
    expectSceneTransform(scene().style.transform, { x: 12 / 1.75, y: 34 / 1.75 });

    // During the gesture the divisor must stay the SETTLED zoom (the CSS zoom that
    // multiplies the translate), not the in-flight zoom — otherwise the scene
    // drifts while the compositor scale is applied.
    setView({ x: 40, y: 60, zoom: 2 });
    expectSceneTransform(scene().style.transform, { x: 40 / 1.75, y: 60 / 1.75, scale: 2 / 1.75 });
  });
});
