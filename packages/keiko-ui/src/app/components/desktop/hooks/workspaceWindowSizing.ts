"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { WIN_TYPES } from "../windows/WindowsRegistry";
import type { AppWindow, SnapPrev } from "../windows/types";
import type { ViewportWorld } from "./useWorkspace.types";
import { fitsFrontWindow, viewportOf } from "./workspaceArrangement";
import { clampWorkspaceWindowOrigin } from "../windowRecovery";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";

function geometryOf(window: AppWindow): SnapPrev {
  const { x, y, w, h } = window;
  return { x, y, w, h };
}

function sameGeometry(window: AppWindow, previous: SnapPrev): boolean {
  return (
    window.x === previous.x &&
    window.y === previous.y &&
    window.w === previous.w &&
    window.h === previous.h
  );
}

/** A display-only frame for a stored window, valid while the stored frame is unchanged. */
export interface DisplayFit {
  readonly from: SnapPrev;
  readonly to: SnapPrev;
}

function overlapsViewport(window: AppWindow, vp: ViewportWorld): boolean {
  return (
    window.x < vp.x + vp.w &&
    window.x + window.w > vp.x &&
    window.y < vp.y + vp.h &&
    window.y + window.h > vp.y
  );
}

/**
 * Fits one floating window vertically into the visible workspace (the viewport already ends above
 * the dock): move it up first, then shrink it, never below its type's minimum height.
 */
function fitWindowVertically(window: AppWindow, vp: ViewportWorld): SnapPrev | undefined {
  const overflow = window.y + window.h - (vp.y + vp.h);
  if (overflow <= 0) return undefined;
  const minH = WIN_TYPES[window.type].min.h;
  const h = window.h <= vp.h ? window.h : Math.max(minH, vp.h);
  const y = Math.max(vp.y, Math.min(window.y, vp.y + vp.h - h));
  return { x: window.x, y, w: window.w, h };
}

export interface DisplayFitOptions {
  /**
   * Shows a window whose title bar a smaller workspace left out of reach at the nearest grabbable
   * position (audit C132). Like every display fit it never rewrites the stored frame (#4587).
   */
  readonly recoverStranded?: boolean;
}

function recoverStrandedWindow(window: AppWindow, vp: ViewportWorld): AppWindow {
  const { x, y } = clampWorkspaceWindowOrigin(window, vp);
  return x === window.x && y === window.y ? window : { ...window, x, y };
}

function displayFitFor(
  window: AppWindow,
  vp: ViewportWorld,
  zoom: number,
  recover: boolean,
): SnapPrev | undefined {
  const shown = recover ? recoverStrandedWindow(window, vp) : window;
  const vertical =
    zoom <= 1 && overlapsViewport(shown, vp) ? fitWindowVertically(shown, vp) : undefined;
  if (vertical !== undefined) return vertical;
  return shown === window ? undefined : geometryOf(shown);
}

/**
 * Computes display-only frames for windows that overflow the visible workspace. Stored frames are
 * never rewritten, so a later, larger screen shows the original geometry again. Maximized and
 * minimized windows are left alone; off-screen windows only with `recoverStranded`, and zoomed-in
 * views keep their height.
 */
export function computeDisplayFits(
  windows: readonly AppWindow[],
  vp: ViewportWorld,
  zoom: number,
  options: DisplayFitOptions = {},
): ReadonlyMap<string, DisplayFit> {
  const fits = new Map<string, DisplayFit>();
  if (vp.w <= 0 || vp.h <= 0) return fits;
  const recover = options.recoverStranded === true;
  for (const window of windows) {
    if (window.max || window.minimized === true) continue;
    const to = displayFitFor(window, vp, zoom, recover);
    if (to !== undefined) fits.set(window.id, { from: geometryOf(window), to });
  }
  return fits;
}

function countStrandedWindows(windows: readonly AppWindow[], vp: ViewportWorld): number {
  return windows.filter(
    (window) => !isHiddenWindow(window) && recoverStrandedWindow(window, vp) !== window,
  ).length;
}

/**
 * Applies fits whose stored frame is still current. A window the person only moved keeps the fitted
 * size at its new position (a drag stores x/y alone, so dropping the size would grow it back below
 * the visible area); one the person resized is shown as stored.
 */
export function applyDisplayFits(
  windows: readonly AppWindow[],
  fits: ReadonlyMap<string, DisplayFit>,
): readonly AppWindow[] {
  if (fits.size === 0) return windows;
  let changed = false;
  const next = windows.map((window) => {
    const fit = fits.get(window.id);
    if (fit === undefined) return window;
    if (!sameGeometry(window, fit.from)) {
      if (window.w !== fit.from.w || window.h !== fit.from.h) return window;
      changed = true;
      return { ...window, w: fit.to.w, h: fit.to.h };
    }
    changed = true;
    return { ...window, ...fit.to };
  });
  return changed ? next : windows;
}

function isHiddenWindow(window: AppWindow): boolean {
  return window.max || window.minimized === true;
}

function mergeFits(
  current: ReadonlyMap<string, DisplayFit>,
  ids: readonly string[],
  next: ReadonlyMap<string, DisplayFit>,
): ReadonlyMap<string, DisplayFit> {
  const merged = new Map(current);
  for (const id of ids) merged.delete(id);
  for (const [id, fit] of next) merged.set(id, fit);
  return merged;
}

function useObservedSize(wsRef: RefObject<HTMLElement | null>): {
  readonly w: number;
  readonly h: number;
} {
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = wsRef.current;
    if (el === null || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => {
      const rect = el.getBoundingClientRect();
      setSize((prev) =>
        prev.w === rect.width && prev.h === rect.height ? prev : { w: rect.width, h: rect.height },
      );
    });
    observer.observe(el);
    return (): void => {
      observer.disconnect();
    };
  }, [wsRef]);
  return size;
}

const RECOVER_STRANDED: DisplayFitOptions = { recoverStranded: true };

/** Reports a change in how many windows are shown within reach instead of at their stored frame. */
function useStrandedWindowReport(): (count: number) => void {
  const reported = useRef(0);
  return useCallback((count: number): void => {
    if (count === reported.current) return;
    reported.current = count;
    if (count === 0) return;
    reportClientDiagnostic("Workspace window shown within reach of the visible area.", {
      composerActivity: "workspace-viewport-fitted",
    });
  }, []);
}

/**
 * Display fits are computed when a layout is restored and when a window reappears (un-minimized or
 * un-maximized, that window only). Pan and zoom never recompute them, so a window the person
 * deliberately panned below the fold stays put. A workspace resize scales the arrangement as a
 * whole (workspaceArrangement.ts) and corrects no window on its own, which would push it over its
 * neighbours (#4756); it only refreshes the fits that are already shown.
 */
export function useDisplayFittedWindows(
  wsRef: RefObject<HTMLElement | null>,
  windows: readonly AppWindow[] | null,
  view: { readonly x: number; readonly y: number; readonly zoom: number },
): readonly AppWindow[] | null {
  const [fits, setFits] = useState<ReadonlyMap<string, DisplayFit>>(new Map());
  const size = useObservedSize(wsRef);
  const latest = useRef({ windows, view, size, fits });
  latest.current = { windows, view, size, fits };
  const hidden = useRef(new Map<string, boolean>());
  const restoreFitted = useRef(false);
  const reportStranded = useStrandedWindowReport();
  const restored = windows !== null;
  useEffect(() => {
    const { windows: current, view: v, fits: shown } = latest.current;
    if (current === null || size.w <= 0 || size.h <= 0) return;
    const vp = viewportOf(size, v);
    const subject = restoreFitted.current ? current.filter((w) => shown.has(w.id)) : current;
    restoreFitted.current = true;
    reportStranded(countStrandedWindows(subject, vp));
    setFits(computeDisplayFits(subject, vp, v.zoom, RECOVER_STRANDED));
  }, [size, restored, reportStranded]);
  useEffect(() => {
    if (windows === null) return;
    const previous = hidden.current;
    hidden.current = new Map(windows.map((w) => [w.id, isHiddenWindow(w)]));
    const reappeared = windows.filter((w) => previous.get(w.id) === true && !isHiddenWindow(w));
    const { size: s, view: v } = latest.current;
    if (reappeared.length === 0 || s.w <= 0 || s.h <= 0) return;
    const next = computeDisplayFits(reappeared, viewportOf(s, v), v.zoom, RECOVER_STRANDED);
    setFits((current) =>
      mergeFits(
        current,
        reappeared.map((w) => w.id),
        next,
      ),
    );
  }, [windows]);
  return useMemo(() => {
    if (windows === null) return null;
    if (!fitsFrontWindow(size)) return applyDisplayFits(windows, fits);
    // Keep the frame local to the display. Switching windows or widening the workspace restores it.
    // Adding zero keeps an unmoved view at 0 and never at -0.
    const { x, y, w, h } = viewportOf(size, view);
    const viewport = { x: x + 0, y: y + 0, w, h };
    return windows.map((win) =>
      win.minimized === true ? win : { ...win, ...viewport, compactFrame: true },
    );
  }, [windows, fits, size, view]);
}
