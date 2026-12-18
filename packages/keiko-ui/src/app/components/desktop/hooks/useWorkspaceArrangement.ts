"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import type { AppWindow, CanvasSize, View } from "../windows/types";
import type { ViewportWorld } from "./useWorkspace.types";
import { enforceWorkspaceWindowInvariants } from "./workspace-persistence";
import {
  adoptCanvas,
  anchorCamera,
  cameraFor,
  canvasForScreen,
  hidesArrangement,
  sameCanvas,
  sameView,
  showWindows,
  updateStoredWindows,
  viewportOf,
  type AnchoredCamera,
  type CameraAnchor,
  type WorkspaceArrangement,
} from "./workspaceArrangement";

type WindowsUpdate = SetStateAction<AppWindow[] | null>;

interface WindowLayout {
  /** The saved layout: every frame as placed, with the canvas it was placed on. */
  readonly stored: AppWindow[] | null;
  /** The same windows as shown on the current canvas. Everything on screen works with these. */
  readonly wins: AppWindow[] | null;
  readonly canvas: CanvasSize | null;
}

export interface WorkspaceWindowState {
  readonly wins: AppWindow[] | null;
  readonly winsRef: RefObject<AppWindow[]>;
  readonly winsReadyRef: RefObject<boolean>;
  readonly storedWins: AppWindow[] | null;
  readonly readStoredWins: () => AppWindow[];
  /** Updates the windows as shown; only frames the update changed are stored again. */
  readonly setWins: Dispatch<WindowsUpdate>;
  /** Replaces saved frames as they are: restore, sync and parking. */
  readonly setStoredWins: Dispatch<WindowsUpdate>;
  readonly setCanvas: (canvas: CanvasSize) => void;
}

function resolveUpdate(update: WindowsUpdate, current: AppWindow[] | null): AppWindow[] | null {
  return typeof update === "function" ? update(current) : update;
}

const EMPTY_LAYOUT: WindowLayout = { stored: null, wins: null, canvas: null };

export function useWorkspaceWindowState(): WorkspaceWindowState {
  const [layout, setLayout] = useState<WindowLayout>(EMPTY_LAYOUT);
  const committedRef = useRef<WindowLayout>(EMPTY_LAYOUT);
  const winsRef = useRef<AppWindow[]>([]);
  const winsReadyRef = useRef(false);
  const commit = useCallback((stored: AppWindow[] | null, canvas: CanvasSize | null): void => {
    const committed = committedRef.current;
    if (stored === committed.stored && canvas === committed.canvas) return;
    const wins = stored === null ? null : showWindows(stored, canvas);
    committedRef.current = { stored, canvas, wins };
    winsRef.current = wins ?? [];
    winsReadyRef.current = wins !== null;
    setLayout(committedRef.current);
  }, []);
  const setStoredWins = useCallback(
    (update: WindowsUpdate): void => {
      const { stored, canvas } = committedRef.current;
      const next = resolveUpdate(update, stored);
      commit(next === null ? null : enforceWorkspaceWindowInvariants(next), canvas);
    },
    [commit],
  );
  const setWins = useCallback(
    (update: WindowsUpdate): void => {
      const { canvas } = committedRef.current;
      setStoredWins((stored) =>
        updateStoredWindows(stored, canvas, (shown) => resolveUpdate(update, shown)),
      );
    },
    [setStoredWins],
  );
  const setCanvas = useCallback(
    (canvas: CanvasSize): void => {
      const { stored, canvas: current } = committedRef.current;
      if (!sameCanvas(current, canvas)) commit(stored, canvas);
    },
    [commit],
  );
  const readStoredWins = useCallback((): AppWindow[] => committedRef.current.stored ?? [], []);
  return {
    wins: layout.wins,
    winsRef,
    winsReadyRef,
    storedWins: layout.stored,
    readStoredWins,
    setWins,
    setStoredWins,
    setCanvas,
  };
}

export interface WorkspaceCamera {
  /** The anchor to save with a view, so the view fits a screen of another size after a reload. */
  readonly anchorOf: (view: View) => CameraAnchor | undefined;
  /** The view that shows the same part of the arrangement after the workspace changed size. */
  readonly follow: (view: View, next: WorkspaceArrangement) => View;
}

export function useWorkspaceCamera(restored: AnchoredCamera | undefined): WorkspaceCamera {
  const anchoredRef = useRef<AnchoredCamera | undefined>(restored);
  const arrangementRef = useRef<WorkspaceArrangement | null>(null);
  const anchorOf = useCallback((view: View): CameraAnchor | undefined => {
    const anchored = anchoredRef.current;
    if (anchored !== undefined && sameView(anchored.shown, view)) return anchored.anchor;
    if (arrangementRef.current === null) return undefined;
    const anchor = anchorCamera(view, arrangementRef.current, anchored);
    anchoredRef.current = { anchor, shown: view };
    return anchor;
  }, []);
  const follow = useCallback(
    (view: View, next: WorkspaceArrangement): View => {
      // A view without an anchor is the default or was saved before anchors: it showed the screen
      // as it was, without zooming out for a larger canvas.
      const anchor =
        anchorOf(view) ?? anchorCamera(view, { screen: next.screen, canvas: next.screen });
      const target = cameraFor(anchor, next);
      const shown = sameView(target, view) ? view : target;
      arrangementRef.current = next;
      anchoredRef.current = { anchor, shown };
      return shown;
    },
    [anchorOf],
  );
  return useMemo(() => ({ anchorOf, follow }), [anchorOf, follow]);
}

const ARRANGEMENT_REPORT_DELAY_MS = 300;

/** One body-free line per finished size change, not one per step of a dragged browser edge. */
function useArrangementReport(): () => void {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancel = useCallback((): void => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = null;
  }, []);
  useEffect(() => cancel, [cancel]);
  return useCallback((): void => {
    cancel();
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      reportClientDiagnostic("Workspace arrangement scaled to the available space.", {
        composerActivity: "workspace-viewport-fitted",
      });
    }, ARRANGEMENT_REPORT_DELAY_MS);
  }, [cancel]);
}

function screenOf(element: HTMLElement | null): CanvasSize | null {
  const rect = element?.getBoundingClientRect();
  if (rect === undefined || rect.width <= 0 || rect.height <= 0) return null;
  return { w: rect.width, h: rect.height };
}

function useResizeArrangement(wsRef: RefObject<HTMLElement | null>, arrange: () => void): void {
  useEffect(() => {
    const element = wsRef.current;
    if (element === null || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(arrange);
    observer.observe(element);
    return (): void => {
      observer.disconnect();
    };
  }, [arrange, wsRef]);
}

/** A window that is maximized, restored or covered by another one changes which canvas is needed. */
function useFrontWindowArrangement(stored: AppWindow[] | null, arrange: () => void): void {
  const hidden = stored === null ? null : hidesArrangement(stored);
  // Before the browser paints, so the window never appears at the scale of the other state.
  useLayoutEffect(() => {
    if (hidden !== null) arrange();
  }, [hidden, arrange]);
}

interface WorkspaceArrangementArgs {
  readonly wsRef: RefObject<HTMLElement | null>;
  readonly viewRef: { readonly current: View };
  readonly camera: WorkspaceCamera;
  readonly placeView: (view: View) => void;
  readonly windows: Pick<
    WorkspaceWindowState,
    "storedWins" | "readStoredWins" | "setWins" | "setStoredWins" | "setCanvas"
  >;
  /** Keeps maximized windows on the viewport; returns its input when nothing changes. */
  readonly fitMaximized: (windows: AppWindow[], viewport: ViewportWorld) => AppWindow[];
}

export interface WorkspaceArranger {
  /** Shows the stored arrangement on the workspace as it is now. Never rewrites a placed frame. */
  readonly arrange: () => void;
  /** Records the canvas of windows saved by a version that did not record one. */
  readonly adopt: (stored: AppWindow[]) => AppWindow[];
}

export function useWorkspaceArrangement({
  wsRef,
  viewRef,
  camera,
  placeView,
  windows,
  fitMaximized,
}: WorkspaceArrangementArgs): WorkspaceArranger {
  const { readStoredWins, setWins, setStoredWins, setCanvas } = windows;
  const arrangedRef = useRef<WorkspaceArrangement | null>(null);
  const report = useArrangementReport();
  const adopt = useCallback(
    (stored: AppWindow[]): AppWindow[] => {
      const screen = screenOf(wsRef.current);
      return screen === null ? stored : adoptCanvas(stored, screen, viewRef.current);
    },
    [viewRef, wsRef],
  );
  const arrange = useCallback((): void => {
    const screen = screenOf(wsRef.current);
    if (screen === null) return;
    setStoredWins((stored) => (stored === null ? stored : adopt(stored)));
    const stored = readStoredWins();
    const next: WorkspaceArrangement = { screen, canvas: canvasForScreen(stored, screen) };
    const previous = arrangedRef.current;
    if (!sameCanvas(previous?.canvas, next.canvas) || !sameCanvas(previous?.screen, screen)) {
      arrangedRef.current = next;
      placeView(camera.follow(viewRef.current, next));
      setCanvas(next.canvas);
      if (previous !== null && stored.length > 0) report();
    }
    const viewport = viewportOf(screen, viewRef.current);
    setWins((shown) => (shown === null ? shown : fitMaximized(shown, viewport)));
  }, [
    adopt,
    camera,
    fitMaximized,
    placeView,
    readStoredWins,
    report,
    setCanvas,
    setStoredWins,
    setWins,
    viewRef,
    wsRef,
  ]);
  useResizeArrangement(wsRef, arrange);
  useFrontWindowArrangement(windows.storedWins, arrange);
  return useMemo(() => ({ arrange, adopt }), [arrange, adopt]);
}
