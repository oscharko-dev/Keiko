"use client";

import { clampWorkspaceWindowOrigin } from "../windowRecovery";
import { WIN_TYPES } from "../windows/WindowsRegistry";
import type { AppWindow, CanvasSize, SnapPrev, View } from "../windows/types";
import type { ViewportWorld } from "./useWorkspace.types";

/**
 * The arrangement of a workspace scales with the workspace (#4756).
 *
 * Every stored window frame is recorded together with the canvas size it was placed on. The shown
 * frame is derived from it for the current canvas, with one factor per axis for every window. One
 * shared factor keeps order, relative position and relative size, so windows that do not overlap
 * at one size do not overlap at any other. A resize only changes the current canvas: the stored
 * frames are the single source and are never rewritten by it.
 */

/** The camera never shows the workspace smaller than this. */
export const MIN_WORKSPACE_ZOOM = 0.3;
export const LARGEST_CANVAS_FACTOR = 1 / MIN_WORKSPACE_ZOOM;

/** The part of the canvas that a screen shows through a view. */
export function viewportOf(screen: CanvasSize, view: View): ViewportWorld {
  return {
    // Subtracting from zero keeps an unmoved view at 0 and never at -0.
    x: 0 - view.x / view.zoom,
    y: 0 - view.y / view.zoom,
    w: screen.w / view.zoom,
    h: screen.h / view.zoom,
  };
}

export function sameCanvas(a: CanvasSize | null | undefined, b: CanvasSize | null): boolean {
  if (a === undefined || a === null || b === null) return false;
  return a.w === b.w && a.h === b.h;
}

function sameFrame(a: SnapPrev, b: SnapPrev): boolean {
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

/**
 * The frame that belongs to the arrangement. A maximized window fills the viewport on its own; its
 * place in the arrangement is the frame it returns to.
 */
function arrangedFrame(window: AppWindow): SnapPrev | undefined {
  return window.max ? window.prev : window;
}

function withArrangedFrame(window: AppWindow, frame: SnapPrev): AppWindow {
  const { x, y, w, h } = frame;
  return window.max ? { ...window, prev: { x, y, w, h } } : { ...window, x, y, w, h };
}

/**
 * Scales edges, not sizes: two windows that share an edge still share it after rounding, so
 * rounding can never make neighbours overlap.
 */
function scaleFrame(frame: SnapPrev, from: CanvasSize, to: CanvasSize): SnapPrev {
  const sx = to.w / from.w;
  const sy = to.h / from.h;
  const x = Math.round(frame.x * sx);
  const y = Math.round(frame.y * sy);
  return {
    x,
    y,
    w: Math.max(1, Math.round((frame.x + frame.w) * sx) - x),
    h: Math.max(1, Math.round((frame.y + frame.h) * sy) - y),
  };
}

function withoutCanvas(window: AppWindow): AppWindow {
  if (window.canvas === undefined) return window;
  const { canvas: _canvas, ...shown } = window;
  return shown;
}

function withCanvas(window: AppWindow, canvas: CanvasSize | null | undefined): AppWindow {
  return canvas === null || canvas === undefined
    ? withoutCanvas(window)
    : { ...window, canvas: { w: canvas.w, h: canvas.h } };
}

function deriveShownWindow(stored: AppWindow, canvas: CanvasSize | null): AppWindow {
  const frame = arrangedFrame(stored);
  const shown = withoutCanvas(stored);
  if (stored.canvas === undefined || canvas === null || frame === undefined) return shown;
  if (sameCanvas(stored.canvas, canvas)) return shown;
  return withArrangedFrame(shown, scaleFrame(frame, stored.canvas, canvas));
}

interface ShownWindow {
  readonly canvas: CanvasSize | null;
  readonly window: AppWindow;
}

// A stored window keeps one shown object per canvas, so an unchanged window keeps its identity and
// the memoized window frames do not render again.
const shownByStored = new WeakMap<AppWindow, ShownWindow>();

export function showWindow(stored: AppWindow, canvas: CanvasSize | null): AppWindow {
  if (stored.canvas === undefined) return stored;
  const known = shownByStored.get(stored);
  if (known !== undefined && (known.canvas === canvas || sameCanvas(known.canvas, canvas))) {
    return known.window;
  }
  const window = deriveShownWindow(stored, canvas);
  shownByStored.set(stored, { canvas, window });
  return window;
}

/** Returns the same array when no window needs a derived frame. */
export function showWindows(stored: AppWindow[], canvas: CanvasSize | null): AppWindow[] {
  const shown = stored.map((window) => showWindow(window, canvas));
  return shown.every((window, index) => window === stored[index]) ? stored : shown;
}

function storeWindow(
  next: AppWindow,
  stored: AppWindow | undefined,
  canvas: CanvasSize | null,
): AppWindow {
  if (stored === undefined) return withCanvas(next, canvas);
  const shown = showWindow(stored, canvas);
  if (next === shown) return stored;
  const placed = arrangedFrame(stored);
  const before = arrangedFrame(shown);
  const after = arrangedFrame(next);
  const kept =
    placed !== undefined && before !== undefined && after !== undefined && sameFrame(after, before);
  return kept
    ? withCanvas(withArrangedFrame(next, placed), stored.canvas)
    : withCanvas(next, canvas ?? stored.canvas);
}

/**
 * Applies an update made on the shown windows to the stored ones. A window whose shown frame did
 * not change keeps its stored frame exactly; a window the person moved, resized, opened or tiled
 * is stored as shown, on the current canvas.
 */
export function updateStoredWindows(
  stored: AppWindow[] | null,
  canvas: CanvasSize | null,
  update: (shown: AppWindow[] | null) => AppWindow[] | null,
): AppWindow[] | null {
  const shown = stored === null ? null : showWindows(stored, canvas);
  const next = update(shown);
  if (next === null) return null;
  if (next === shown) return stored;
  const storedById = new Map((stored ?? []).map((window) => [window.id, window]));
  const result = next.map((window) => storeWindow(window, storedById.get(window.id), canvas));
  const unchanged =
    stored?.length === result.length && result.every((window, index) => window === stored[index]);
  return unchanged ? stored : result;
}

function isStranded(frame: SnapPrev, screen: CanvasSize): boolean {
  const reachable = clampWorkspaceWindowOrigin(frame, { x: 0, y: 0, ...screen });
  return reachable.x !== frame.x || reachable.y !== frame.y;
}

/**
 * The canvas of a layout saved before frames were recorded with one. A window beyond the reach of
 * an unmoved camera shows that the layout comes from a larger screen; that screen was at least as
 * large as the arrangement. Anything else was arranged on the screen as it is.
 */
function canvasOfEarlierLayout(
  frames: readonly SnapPrev[],
  screen: CanvasSize,
  view: View,
): CanvasSize {
  const unmoved = view.x === 0 && view.y === 0 && view.zoom === 1;
  if (!unmoved || !frames.some((frame) => isStranded(frame, screen))) return screen;
  const right = Math.max(screen.w, ...frames.map((frame) => frame.x + frame.w));
  const bottom = Math.max(screen.h, ...frames.map((frame) => frame.y + frame.h));
  return {
    w: Math.min(right, screen.w * LARGEST_CANVAS_FACTOR),
    h: Math.min(bottom, screen.h * LARGEST_CANVAS_FACTOR),
  };
}

/** Records a canvas for every window that has none yet. Windows that have one are left alone. */
export function adoptCanvas(stored: AppWindow[], screen: CanvasSize, view: View): AppWindow[] {
  const earlier = stored.filter((window) => window.canvas === undefined);
  if (earlier.length === 0) return stored;
  const frames = earlier.flatMap((window) => arrangedFrame(window) ?? []);
  const canvas = canvasOfEarlierLayout(frames, screen, view);
  return stored.map((window) =>
    window.canvas === undefined ? withCanvas(window, canvas) : window,
  );
}

/** How far one axis has to grow beyond the screen before the window is usable at its minimum. */
function axisFactor(size: number, minimum: number, placedOn: number, screen: number): number {
  return (Math.min(minimum, size) * placedOn) / (size * screen);
}

function windowFactor(window: AppWindow, screen: CanvasSize): number {
  const frame = arrangedFrame(window);
  if (frame === undefined || window.canvas === undefined) return 1;
  const { min } = WIN_TYPES[window.type];
  return Math.max(
    axisFactor(frame.w, min.w, window.canvas.w, screen.w),
    axisFactor(frame.h, min.h, window.canvas.h, screen.h),
  );
}

/** The window in front: the highest one that is not minimized. */
export function topZ(windows: readonly AppWindow[]): AppWindow | null {
  let front: AppWindow | null = null;
  for (const window of windows) {
    if (window.minimized !== true && (front === null || window.z > front.z)) front = window;
  }
  return front;
}

/** A maximized window in front covers the workspace, so nothing of the arrangement is visible. */
export function hidesArrangement(windows: readonly AppWindow[]): boolean {
  return topZ(windows)?.max === true;
}

/**
 * The canvas a screen shows. It is the screen itself as long as every window keeps its usable
 * minimum size. On a smaller screen the canvas stays larger than the screen and the camera zooms
 * out to show all of it, so windows never have to overlap to keep their minimum. A maximized window
 * in front needs no larger canvas: zoomed out, its controls would only become too small to use.
 */
export function canvasForScreen(stored: readonly AppWindow[], screen: CanvasSize): CanvasSize {
  if (hidesArrangement(stored)) return screen;
  const factor = Math.min(
    LARGEST_CANVAS_FACTOR,
    Math.max(1, ...stored.map((window) => windowFactor(window, screen))),
  );
  return factor === 1 ? screen : { w: screen.w * factor, h: screen.h * factor };
}

/** The workspace as currently shown: the screen it has and the canvas that screen shows. */
export interface WorkspaceArrangement {
  readonly screen: CanvasSize;
  readonly canvas: CanvasSize;
}

/** A camera position that does not depend on the screen: a zoom and a share of the canvas. */
export interface CameraAnchor {
  /** The zoom the person chose, and the canvas factor it was chosen at. */
  readonly zoom: number;
  readonly factor: number;
  /** The canvas point at the top left of the screen, as a share of the canvas. */
  readonly left: number;
  readonly top: number;
}

/** An anchor together with the view it was last shown as. */
export interface AnchoredCamera {
  readonly anchor: CameraAnchor;
  readonly shown: View;
}

function canvasFactor({ screen, canvas }: WorkspaceArrangement): number {
  return canvas.w / screen.w;
}

/** `previous` keeps the chosen zoom when the person only panned since. */
export function anchorCamera(
  view: View,
  arrangement: WorkspaceArrangement,
  previous?: AnchoredCamera,
): CameraAnchor {
  const chosen =
    previous?.shown.zoom === view.zoom
      ? previous.anchor
      : { zoom: view.zoom, factor: canvasFactor(arrangement) };
  return {
    zoom: chosen.zoom,
    factor: chosen.factor,
    left: -view.x / view.zoom / arrangement.canvas.w,
    top: -view.y / view.zoom / arrangement.canvas.h,
  };
}

/** At the 320 CSS pixel reflow width, fit one window at the chosen zoom. */
export function fitsFrontWindow(screen: CanvasSize): boolean {
  return screen.w > 0 && screen.h > 0 && screen.w <= 320;
}

export function cameraFor(anchor: CameraAnchor, arrangement: WorkspaceArrangement): View {
  const factor = fitsFrontWindow(arrangement.screen) ? 1 : canvasFactor(arrangement);
  const zoom = Math.max(MIN_WORKSPACE_ZOOM, anchor.zoom * Math.min(1, anchor.factor / factor));
  return {
    zoom,
    x: 0 - anchor.left * arrangement.canvas.w * zoom,
    y: 0 - anchor.top * arrangement.canvas.h * zoom,
  };
}

const VIEW_TOLERANCE_PX = 0.01;
const VIEW_TOLERANCE_ZOOM = 1e-6;

/** Whether two views are the same apart from floating-point noise. */
export function sameView(a: View, b: View): boolean {
  return (
    Math.abs(a.zoom - b.zoom) < VIEW_TOLERANCE_ZOOM &&
    Math.abs(a.x - b.x) < VIEW_TOLERANCE_PX &&
    Math.abs(a.y - b.y) < VIEW_TOLERANCE_PX
  );
}
