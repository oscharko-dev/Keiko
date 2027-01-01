"use client";

import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DependencyList,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { takesTextInput } from "../interactionGuards";
import { isWindowTypeOffered } from "../windows/interfaceOffer";
import type { SnapZone } from "../windows/connectionUtils";
import { WIN_TYPES, type WindowType } from "../windows/WindowsRegistry";
import { windowClosePreparation } from "../windows/chatWindowActivity";
import type { AppWindow, Connection, ConnectingState, SnapPrev, View } from "../windows/types";
import { createVisibilityPoller } from "@/lib/visibility-poller";
import { clampWorkspaceWindowOrigin } from "../windowRecovery";
import type {
  ConnectionOutcome,
  ChatBindingTarget,
  FilesScopeBindReply,
  ChatUnbindTarget,
  UseWorkspaceResult,
  ViewportWorld,
  WorkspaceApi,
  WorkspaceClipboardCaptureResult,
  WorkspaceClipboardCutResult,
  WorkspaceClipboardPasteResult,
} from "./useWorkspace.types";
import {
  NO_HIDDEN_WINDOWS,
  keepHiddenWindows,
  sanitizePersistedWorkspace,
  splitHiddenWindows,
  withHiddenWindows,
  type WorkspaceLayout,
} from "./workspace-persistence";
import {
  WORKSPACE_CLIPBOARD_PASTE_OFFSET_PX,
  admitWorkspaceWindows,
  buildWorkspaceClipboardPayload,
  duplicateWorkspaceClipboardWindows,
} from "./workspaceClipboard";
import {
  NO_PARKED_WORKSPACE,
  mergeParkedWorkspace,
  parkOverLimit,
  pruneParkedConnections,
  reopenParked,
  splitParkedWorkspace,
  workspaceTeardownIndex,
  workspaceWindowCapacity,
  withoutParkedConnections,
  type ParkedWorkspace,
} from "./workspaceParking";
import {
  classifyToolToggle,
  boundGitChangeRelationshipIdOf,
  boundConnectorScopeOf,
  filesVisibleScope,
  isScopeConnected,
  connectorChatBind,
  connectionTeardownScope,
  chatUnbindTarget,
  isWorkspaceWindowSelectable,
  makeConnectActions,
  makeLayoutActions,
  makeMutations,
  makeSnapActions,
  moveSelectedWorkspaceWindows,
  normalizeWorkspaceSelection,
  replaceWorkspaceSelection,
  toggleWorkspaceSelection,
  type GitChangeBindSelection,
  type ConnectArgs,
  topmostWindowOfType,
} from "./workspaceActions";
import {
  chatHandoffReferenceOf,
  lowestFreeWorkbenchSlot,
  opensNewWorkbench,
  workbenchHandoffReference,
  workbenchHandoffReviewKey,
} from "./codingWorkbenchSlots";
import {
  codingWorkbenchHandoffReviewAllowsClose,
  codingWorkbenchWindowId,
} from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import type { ChatConnectedScope, ChatGitChangeScope, ChatConnectorSelection } from "@/lib/types";
import type { WorkspaceUiSelectionState } from "@oscharko-dev/keiko-contracts";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import {
  useWorkspaceArrangement,
  useWorkspaceCamera,
  useWorkspaceWindowState,
  type WorkspaceArranger,
  type WorkspaceCamera,
} from "./useWorkspaceArrangement";
import {
  fitsFrontWindow,
  LARGEST_CANVAS_FACTOR,
  MIN_WORKSPACE_ZOOM,
  topZ,
  viewportOf,
  type AnchoredCamera,
  type CameraAnchor,
} from "./workspaceArrangement";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { bffRequestErrorKind } from "@/lib/http";
import { chatConnectedScopeIdentity } from "@oscharko-dev/keiko-contracts/bff-wire";
import { DEFAULT_PARALLEL_SESSION_LIMIT } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { connectedScopeFingerprint } from "./workspaceScopeIdentity";
import { protectWorkspaceLayout, useWorkspaceLayoutLock } from "./useWorkspaceLayoutLock";
import { useBeforeDraftUnload } from "./useChatDraft";
import {
  WorkspaceStorageScopeContext,
  announceWorkspaceStorageChanged,
  isWorkspaceStorageChanged,
  workspaceStorageKey,
} from "./workspace-storage";
import { sessionRead } from "../../../../lib/inflight-reads";

export type { AppWindow, View };
export type { UseWorkspaceResult, ViewportWorld };

function closePreparationFor(window: AppWindow): ReturnType<typeof windowClosePreparation> {
  const preparation = windowClosePreparation(window.id);
  return preparation?.acceptsConfig?.(window.cfg) === false ? undefined : preparation;
}

function isWorkspaceWindowCloseReady(window: AppWindow | undefined, prepared: AppWindow): boolean {
  if (window?.type !== prepared.type) return false;
  const owner = window.type === "coding" ? workbenchHandoffReference(window.cfg) : undefined;
  if (
    owner !== undefined &&
    JSON.stringify(owner) !== JSON.stringify(workbenchHandoffReference(prepared.cfg))
  )
    return false;
  return closePreparationFor(window)?.isReady?.() ?? owner === undefined;
}

function windowCloseReviewKey(window: AppWindow | undefined): string | undefined {
  return window?.type === "coding" ? workbenchHandoffReviewKey(window) : undefined;
}

async function acknowledgeWorkbenchReviewClose(
  key: string,
  isLive: () => boolean,
): Promise<boolean> {
  const { readCodingWorkbenchDraft, writeCodingWorkbenchDraft } =
    await import("@/lib/chat-draft-api");
  if (!isLive()) return false;
  const { text, revision } = await readCodingWorkbenchDraft(key);
  if (!codingWorkbenchHandoffReviewAllowsClose(text) || !isLive()) return false;
  const acknowledged = await writeCodingWorkbenchDraft(key, {
    text: "",
    expectedRevision: revision,
    closeHandoff: true,
  });
  return acknowledged.revision === revision + 1 && acknowledged.text === text;
}

async function prepareWindowClose(window: AppWindow, isLive: () => boolean): Promise<boolean> {
  try {
    const prepare = closePreparationFor(window)?.prepare;
    if (prepare !== undefined) {
      if (!(await prepare())) return false;
    } else if (window.type === "coding" && workbenchHandoffReference(window.cfg) !== undefined) {
      return false;
    }
    const reviewKey = windowCloseReviewKey(window);
    // A paired claim can commit before the slot's layout reference is acknowledged.
    return (
      reviewKey === undefined ||
      (isLive() && (await acknowledgeWorkbenchReviewClose(reviewKey, isLive)))
    );
  } catch (error) {
    reportClientDiagnostic("Window draft close preparation failed.", {
      correlationId: correlationIdOf(error),
      errorKind: bffRequestErrorKind(error),
      errorEvidence: clientErrorEvidence(error),
    });
    return false;
  }
}

type CurrentRef<T> = { current: T };

const WS_LS = "keiko.workspace.v4";
const CONN_LS = "keiko.conns.v1";
const VIEW_LS = "keiko.view";
const WORKSPACE_STATE_API = "/api/workspace/state";
const WORKSPACE_STATE_POLL_MS = 1_500;
const WORKSPACE_STATE_IDLE_POLL_MS = 6_000;
// Exported so the zoom controls in Workspace.tsx can disable themselves at the
// clamp limits instead of swallowing clicks silently (audit C132/C361).
export const MIN_ZOOM = MIN_WORKSPACE_ZOOM;
export const MAX_ZOOM = 2.5;
const CONTENT_MIN_ZOOM = 0.5;
const CONTENT_MAX_ZOOM = 2;
const MIN_CAMERA_ANIMATION_DURATION_MS = 90;
const MAX_CAMERA_ANIMATION_DURATION_MS = 280;
const DIRECT_PAN_SMOOTHNESS_SCALE = 0;
// GEN-PERF-WORKSPACE-004 — how long after the last wheel/pan/zoom view commit the
// data-view-active gesture flag lingers before the wallpaper draw resumes.
const VIEW_ACTIVE_SETTLE_MS = 160;

// Persisted view input is hostile: zoom was clamped but x/y only finite-checked,
// so a tampered keiko.view with e.g. x: 1e300 hydrated a pan the user can never
// navigate back from (and fed absurd values into every world/pixel conversion).
// Clamp — not reject — so a slightly out-of-range value recovers usably.
const MAX_VIEW_PAN = 1_000_000;

function clampViewPan(value: number): number {
  return Math.max(-MAX_VIEW_PAN, Math.min(MAX_VIEW_PAN, value));
}

/** The saved view as stored. Everything in it is untrusted; an unreadable entry is no view. */
function readSavedView(storageScope: string | undefined): Readonly<Record<string, unknown>> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(workspaceStorageKey(VIEW_LS, storageScope));
    const saved: unknown = JSON.parse(raw ?? "null");
    return typeof saved === "object" && saved !== null ? { ...saved } : {};
  } catch (error) {
    reportClientDiagnostic("Saved workspace view could not be read; the default view is shown.", {
      kind: "other",
      errorKind: "validation-failed",
      errorEvidence: clientErrorEvidence(error),
    });
    return {};
  }
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function viewOf({ zoom, x, y }: Readonly<Record<string, unknown>>): View {
  if (typeof zoom !== "number") return { zoom: 1, x: 0, y: 0 };
  return {
    zoom: clampViewZoom(finiteOr(zoom, 1)),
    x: clampViewPan(finiteOr(x, 0)),
    y: clampViewPan(finiteOr(y, 0)),
  };
}

// The saved view also says which part of the arrangement it showed (#4756), so a reload on a screen
// of another size shows the same part. Hostile like the view itself: anything invalid is ignored.
function viewAnchorOf(saved: Readonly<Record<string, unknown>>): CameraAnchor | undefined {
  const { zoom, factor, left, top } = (saved["anchor"] ?? {}) as Readonly<Record<string, unknown>>;
  if (![zoom, factor, left, top].every((value) => Number.isFinite(value))) return undefined;
  return {
    zoom: clampViewZoom(zoom as number),
    factor: Math.max(1, Math.min(LARGEST_CANVAS_FACTOR, factor as number)),
    left: clampViewPan(left as number),
    top: clampViewPan(top as number),
  };
}

interface RestoredView {
  readonly view: View;
  readonly anchored?: AnchoredCamera;
}

function readRestoredView(storageScope: string | undefined): RestoredView {
  const saved = readSavedView(storageScope);
  const view = viewOf(saved);
  const anchor = viewAnchorOf(saved);
  return anchor === undefined ? { view } : { view, anchored: { anchor, shown: view } };
}

function clampViewZoom(z: number): number {
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z));
}

// Review finding on #3305 — NaN must not escape as a zoom. Both Math.min and
// Math.max propagate it, so `Math.max(min, Math.min(max, NaN))` is NaN, and a
// hostile or malformed wheel delta (deltaY: NaN, or a NaN zoom already in
// persisted state) would be written straight into the window and render it at
// an invalid scale. NaN carries no direction to saturate toward, so it falls
// back to the neutral zoom; ±Infinity does carry one and still clamps to the
// bounds below.
function clampContentZoom(z: number): number {
  if (Number.isNaN(z)) return 1;
  return Math.max(CONTENT_MIN_ZOOM, Math.min(CONTENT_MAX_ZOOM, Math.round(z * 10) / 10));
}

function isFormField(el: Element | null): boolean {
  if (el === null) return false;
  return el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT";
}

function textSurfaceFocused(): boolean {
  const focused = document.activeElement;
  return focused !== null && takesTextInput(focused);
}

function persistList<T>(key: string, value: T, storageScope: string | undefined): void {
  try {
    window.localStorage.setItem(workspaceStorageKey(key, storageScope), JSON.stringify(value));
  } catch {
    /* ignore */
  }
}

// Issue #1580 — persistence is debounced so a drag/resize/pan (which mutates wins
// or view every animation frame) no longer fires a synchronous localStorage write
// and a server PUT per frame. A short trailing delay coalesces a whole gesture into
// a single write; a pagehide/visibility-hidden flush guarantees the final state is
// never lost if the tab closes mid-gesture.
const PERSIST_DEBOUNCE_MS = 300;

interface TrailingDebounce {
  readonly schedule: (run: () => void) => void;
  readonly flush: () => void;
  readonly cancel: () => void;
}

function createTrailingDebounce(delayMs: number): TrailingDebounce {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending: (() => void) | null = null;
  const flush = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    const run = pending;
    pending = null;
    if (run !== null) run();
  };
  const schedule = (run: () => void): void => {
    pending = run;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(flush, delayMs);
  };
  const cancel = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    pending = null;
  };
  return { schedule, flush, cancel };
}

// Run `write` on a trailing debounce when `deps` change, and always flush the
// latest pending write on pagehide / visibility-hidden / unmount so a debounced
// localStorage write is never dropped (issue #1580 No-Data-Loss invariant).
function useDebouncedPersist(write: () => void, deps: DependencyList): void {
  const debounceRef = useRef<TrailingDebounce | null>(null);
  debounceRef.current ??= createTrailingDebounce(PERSIST_DEBOUNCE_MS);
  const writeRef = useRef(write);
  writeRef.current = write;

  useEffect(
    () => {
      debounceRef.current?.schedule(() => writeRef.current());
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- deps are forwarded verbatim by the caller
    deps,
  );

  useEffect(() => {
    const debounce = debounceRef.current;
    if (debounce === null) return;
    const flushNow = (): void => debounce.flush();
    const flushOnHide = (): void => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden")
        debounce.flush();
    };
    window.addEventListener("pagehide", flushNow);
    document.addEventListener("visibilitychange", flushOnHide);
    return () => {
      window.removeEventListener("pagehide", flushNow);
      document.removeEventListener("visibilitychange", flushOnHide);
      debounce.flush();
    };
  }, []);
}

interface ArrowState {
  readonly key: string;
  readonly shift: boolean;
}

function applyArrowMove(
  win: AppWindow,
  rect: DOMRect,
  state: ArrowState,
): { x: number; y: number; w: number; h: number } {
  const step = state.shift ? 1 : 16;
  let x = win.x;
  let y = win.y;
  if (state.key === "ArrowRight") x += step;
  else if (state.key === "ArrowLeft") x -= step;
  else if (state.key === "ArrowDown") y += step;
  else if (state.key === "ArrowUp") y -= step;
  const clamped = clampWorkspaceWindowOrigin(
    { x, y, w: win.w },
    { x: 0, y: 0, w: rect.width, h: rect.height },
  );
  x = clamped.x;
  y = clamped.y;
  return { x, y, w: win.w, h: win.h };
}

function applyArrowResize(
  win: AppWindow,
  rect: DOMRect,
  state: ArrowState,
): { x: number; y: number; w: number; h: number } {
  const step = state.shift ? 1 : 16;
  let w = win.w;
  let h = win.h;
  if (state.key === "ArrowRight") w += step;
  else if (state.key === "ArrowLeft") w -= step;
  else if (state.key === "ArrowDown") h += step;
  else if (state.key === "ArrowUp") h -= step;
  const mn = WIN_TYPES[win.type].min;
  w = Math.max(mn.w, Math.min(rect.width, w));
  h = Math.max(mn.h, Math.min(rect.height, h));
  return { x: win.x, y: win.y, w, h };
}

function nextContentZoom(current: number, key: string): number {
  if (key === "0") return 1;
  if (key === "-" || key === "_") return clampContentZoom(current - 0.1);
  return clampContentZoom(current + 0.1);
}

function stepContentWheelZoom(current: number, deltaY: number): number {
  const next = current * Math.exp(-deltaY * 0.0015);
  return Number.isNaN(next) ? 1 : Math.max(CONTENT_MIN_ZOOM, Math.min(CONTENT_MAX_ZOOM, next));
}

export function nextContentZoomFromWheel(current: number, deltaY: number): number {
  return clampContentZoom(stepContentWheelZoom(current, deltaY));
}

export function applyContentWheelZoom(win: AppWindow, deltaY: number): AppWindow {
  const current = win.zoom ?? 1;
  const zoom = nextContentZoomFromWheel(current, deltaY);
  return zoom === current ? win : { ...win, zoom };
}

function accumulatedContentWheelZoom(current: number, deltas: readonly number[]): number {
  let zoom = current;
  for (const deltaY of deltas) zoom = stepContentWheelZoom(zoom, deltaY);
  return zoom;
}

interface ContentWheelContinuation {
  readonly expectedZoom: number;
  readonly rawZoom: number;
}

// Retain fractional movement until publication, while clamping each event in order. A clamp
// reversal cannot be represented by summing deltas. A snapped no-op preserves array identity.
export function applyWheelZoomToWindows(
  ws: AppWindow[] | null,
  windowId: string,
  deltas: readonly number[],
  continuation?: ContentWheelContinuation,
): AppWindow[] | null {
  if (ws === null) return ws;
  const index = ws.findIndex((w) => w.id === windowId);
  const current = index === -1 ? undefined : ws[index];
  if (current === undefined) return ws;
  const currentZoom = current.zoom ?? 1;
  const initial = continuation?.expectedZoom === currentZoom ? continuation.rawZoom : currentZoom;
  const zoom = clampContentZoom(accumulatedContentWheelZoom(initial, deltas));
  if (zoom === currentZoom) return ws;
  const next = ws.slice();
  next[index] = { ...current, zoom };
  return next;
}

export interface WheelContentZoomQueue {
  readonly flush: () => void;
  readonly queue: (windowId: string, deltaY: number) => void;
  readonly cancel: () => void;
}

// Issue #2402 — a trackpad pinch synthesizes ctrl-wheel at 60-120+Hz. Mirror queueView's rAF
// coalescing: deltas for one window accumulate per animation frame and flush as ONE commit.
//
// Replay preserves event order so hitting a bound and reversing behaves the same across frames.
// Exported so cancellation and target-switch bookkeeping can be checked independently.
export function createWheelContentZoomQueue(
  apply: (windowId: string, deltas: readonly number[]) => void,
): WheelContentZoomQueue {
  let frame: number | null = null;
  let pendingWindowId: string | null = null;
  let pendingDeltas: number[] = [];
  const cancelScheduledFrame = (): void => {
    if (frame !== null && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(frame);
    }
    frame = null;
  };
  const flush = (): void => {
    // queue() calls this on a mid-frame target switch and then schedules a new frame; cancelling
    // first keeps at most one frame outstanding, so cancel() below is always complete.
    cancelScheduledFrame();
    const windowId = pendingWindowId;
    const deltas = pendingDeltas;
    pendingWindowId = null;
    pendingDeltas = [];
    if (windowId !== null) apply(windowId, deltas);
  };
  const queue = (windowId: string, deltaY: number): void => {
    // A mid-frame target switch flushes the previous window so deltas never leak across windows.
    if (pendingWindowId !== null && pendingWindowId !== windowId) flush();
    pendingWindowId = windowId;
    pendingDeltas.push(deltaY);
    if (typeof window.requestAnimationFrame !== "function") {
      flush();
      return;
    }
    frame ??= window.requestAnimationFrame(flush);
  };
  const cancel = (): void => {
    cancelScheduledFrame();
    pendingWindowId = null;
    pendingDeltas = [];
  };
  return { queue, cancel, flush };
}

// GEN-UI-KEYBOARD-006 — resolve which window a keyboard chord (move/resize/content
// zoom/snap) acts on from where focus currently is, instead of always the topmost
// window. Walk up from document.activeElement to the nearest
// `.window[data-window-id]` and use that window; return null when focus sits
// outside any window (so the chord no-ops rather than silently mutating a window
// the user is not looking at). The section itself carries tabIndex={-1}, so a
// window-section focus still resolves to its own id here — only a focus entirely
// outside every window falls through to the topZ tiebreak in the caller.
function focusedWindowId(): string | null {
  const active = typeof document === "undefined" ? null : document.activeElement;
  if (!(active instanceof Element)) return null;
  return active.closest<HTMLElement>(".window[data-window-id]")?.dataset.windowId ?? null;
}

interface UsePanZoomArgs {
  readonly storageScope: string | undefined;
  readonly layoutLocked: boolean;
  readonly isLayoutLocked: () => boolean;
  readonly wsRef: RefObject<HTMLElement | null>;
  readonly view: View;
  readonly cameraSmoothness: number;
  readonly winsRef: CurrentRef<AppWindow[]>;
  readonly selectionRef: CurrentRef<WorkspaceUiSelectionState>;
  readonly setView: Dispatch<SetStateAction<View>>;
  readonly setWins: Dispatch<SetStateAction<AppWindow[] | null>>;
  readonly cameraAnchorOf: WorkspaceCamera["anchorOf"];
}

interface QueueViewOptions {
  readonly smoothnessScale?: number;
  readonly minDurationMs?: number;
}

interface PanZoomResult {
  readonly viewRef: CurrentRef<View>;
  readonly worldVP: () => ViewportWorld | null;
  readonly zoomTo: (z: number) => void;
  readonly fitView: () => void;
  readonly resetView: () => void;
  readonly panBy: (dx: number, dy: number) => void;
  readonly placeView: (view: View) => void;
  readonly rect: () => DOMRect | null;
}

function wheelDeltaMultiplier(deltaMode: number): number {
  if (deltaMode === WheelEvent.DOM_DELTA_LINE) return 16;
  if (deltaMode === 2) return 800;
  return 1;
}

export function normalizeWheelDelta(e: WheelEvent): { readonly x: number; readonly y: number } {
  const multiplier = wheelDeltaMultiplier(e.deltaMode);
  return { x: e.deltaX * multiplier, y: e.deltaY * multiplier };
}

function overflowCanScroll(value: string): boolean {
  return value === "auto" || value === "scroll" || value === "overlay";
}

function installWorkspaceWheelListener(
  element: HTMLElement,
  onWheel: (event: WheelEvent) => void,
): () => void {
  element.addEventListener("wheel", onWheel, { passive: false, capture: true });
  reportClientDiagnostic("[keiko] workspace native and virtual scroll routing ready.", {
    composerActivity: "workspace-scroll-ready",
  });
  return (): void => element.removeEventListener("wheel", onWheel, { capture: true });
}

function canScrollVertically(element: HTMLElement, deltaY: number): boolean {
  if (deltaY === 0) return false;
  const style = window.getComputedStyle(element);
  if (!overflowCanScroll(style.overflowY)) return false;
  const maxScrollTop = element.scrollHeight - element.clientHeight;
  if (maxScrollTop <= 1) return false;
  if (deltaY < 0) return element.scrollTop > 0;
  return element.scrollTop < maxScrollTop - 1;
}

function canScrollHorizontally(element: HTMLElement, deltaX: number): boolean {
  if (deltaX === 0) return false;
  const style = window.getComputedStyle(element);
  if (!overflowCanScroll(style.overflowX)) return false;
  const maxScrollLeft = element.scrollWidth - element.clientWidth;
  if (maxScrollLeft <= 1) return false;
  if (deltaX < 0) return element.scrollLeft > 0;
  return element.scrollLeft < maxScrollLeft - 1;
}

function scrollTargetCanConsumeWheel(
  target: EventTarget | null,
  delta: { readonly x: number; readonly y: number },
): boolean {
  if (!(target instanceof Element)) return false;
  const windowElement = target.closest(".window[data-window-id]");
  if (windowElement === null) return false;
  // Virtual editors scroll a surface with overflow:hidden. Cancelling the event in this
  // capture handler prevents its own wheel handler from running, even with scrollable code.
  if (target.closest('[data-workspace-scroll-owner="virtual"]') !== null) return true;
  let current: Element | null = target;
  while (current !== null && current !== windowElement) {
    if (
      current instanceof HTMLElement &&
      (canScrollVertically(current, delta.y) || canScrollHorizontally(current, delta.x))
    ) {
      return true;
    }
    current = current.parentElement;
  }
  return false;
}

function focusedEditorOwnsWheelTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const editor = target.closest(
    '[data-workspace-scroll-owner="virtual"], [contenteditable="true"], textarea',
  );
  return editor !== null && editor.contains(document.activeElement);
}

function activeSelectedWindowId(selection: WorkspaceUiSelectionState): string | null {
  if (
    selection.focusedWindowId !== null &&
    selection.selectedWindowIds.includes(selection.focusedWindowId)
  ) {
    return selection.focusedWindowId;
  }
  return selection.selectedWindowIds.length === 1 ? (selection.selectedWindowIds[0] ?? null) : null;
}

function windowIdFromWheelTarget(target: EventTarget | null): string | null {
  if (!(target instanceof Element)) return null;
  return target.closest<HTMLElement>(".window[data-window-id]")?.dataset.windowId ?? null;
}

function routeLockedWorkspaceWheel(event: WheelEvent, locked: boolean): boolean {
  if (!locked) return false;
  // Every window owns its wheel input, including virtual editors and native scrollers
  // at their boundaries. Background gestures and pinch must not move the camera.
  if (event.ctrlKey || event.metaKey || windowIdFromWheelTarget(event.target) === null)
    event.preventDefault();
  return true;
}

function activeWindowOwnsWheelTarget(
  target: EventTarget | null,
  selection: WorkspaceUiSelectionState,
): boolean {
  const activeWindowId = activeSelectedWindowId(selection);
  return activeWindowId !== null && windowIdFromWheelTarget(target) === activeWindowId;
}

// GEN-PERF-WORKSPACE-005 — the ctrl/cmd-wheel zoom branch re-read
// el.getBoundingClientRect() on EVERY wheel event. A Windows trackpad pinch
// synthesizes ctrl-wheel at 60-120+Hz, so each step paid a synchronous layout
// read (a forced reflow whenever anything — e.g. a streaming chat — dirtied
// layout between events). Cache the rect with a TTL matching the view-active
// settle window: at most one layout read per 160ms of continuous gesture, and
// staleness is bounded by the same window (the workspace rect cannot
// meaningfully change mid-pinch; a real resize refreshes within 160ms).
function createGestureRectReader(el: HTMLElement): () => DOMRect {
  let zoomRect: DOMRect | null = null;
  let zoomRectReadAt = 0;
  return (): DOMRect => {
    const now = Date.now();
    if (zoomRect === null || now - zoomRectReadAt > VIEW_ACTIVE_SETTLE_MS) {
      zoomRect = el.getBoundingClientRect();
      zoomRectReadAt = now;
    }
    return zoomRect;
  };
}

interface ActiveWindowContentZoom {
  readonly route: (event: WheelEvent, selection: WorkspaceUiSelectionState) => boolean;
  readonly cancel: () => void;
}

// Issue #3657 — the active window owns a Ctrl/Command wheel gesture: it zooms that window's content
// and never moves the camera. Any other window keeps routing to workspace zoom (route is false).
function createActiveWindowContentZoom(
  setWins: Dispatch<SetStateAction<AppWindow[] | null>>,
  getWins: () => AppWindow[] | null,
  beforeZoom: () => void,
): ActiveWindowContentZoom {
  let carry: (ContentWheelContinuation & { readonly windowId: string }) | undefined;
  const queue = createWheelContentZoomQueue((windowId, deltas) => {
    const target = getWins()?.find((win) => win.id === windowId);
    if (target === undefined) {
      carry = undefined;
      return;
    }
    const current = target.zoom ?? 1;
    const rawZoom =
      carry?.windowId === windowId && carry.expectedZoom === current ? carry.rawZoom : current;
    const continuation = { expectedZoom: current, rawZoom };
    const nextRaw = accumulatedContentWheelZoom(rawZoom, deltas);
    carry = { windowId, expectedZoom: clampContentZoom(nextRaw), rawZoom: nextRaw };
    // The updater stays pure under React replay; an intervening keyboard change uses its new zoom.
    setWins((ws) => applyWheelZoomToWindows(ws, windowId, deltas, continuation));
  });
  let lastEventAt = Number.NEGATIVE_INFINITY;
  const route = (event: WheelEvent, selection: WorkspaceUiSelectionState): boolean => {
    const windowId = activeWindowOwnsWheelTarget(event.target, selection)
      ? windowIdFromWheelTarget(event.target)
      : null;
    if (windowId === null) return false;
    beforeZoom();
    // One body-free line per gesture, not one per 60-120+Hz wheel event.
    const now = Date.now();
    if (now - lastEventAt > VIEW_ACTIVE_SETTLE_MS) {
      queue.flush();
      carry = undefined;
      reportClientDiagnostic("[keiko] workspace window content zoomed by wheel.", {
        composerActivity: "workspace-window-content-zoomed",
      });
    }
    lastEventAt = now;
    queue.queue(windowId, normalizeWheelDelta(event).y);
    return true;
  };
  return {
    route,
    cancel: (): void => {
      queue.cancel();
      carry = undefined;
    },
  };
}

function frontmostLayoutWindowId(
  wins: readonly AppWindow[],
  options: { readonly includeMinimized: boolean },
): string | null {
  let frontmost: AppWindow | null = null;
  for (const win of wins) {
    if (!options.includeMinimized && win.minimized === true) continue;
    if (frontmost === null || win.z > frontmost.z) frontmost = win;
  }
  return frontmost?.id ?? null;
}

function toolToggleActivationWindowId(
  wins: readonly AppWindow[],
  type: AppWindow["type"],
  windowCapacity: number,
): string | null {
  if (!isWindowTypeOffered(type)) return null;
  const existing = wins.find((win) => win.type === type);
  if (existing === undefined) return wins.length >= windowCapacity ? null : type;
  return classifyToolToggle(wins, type) === "minimize" ? null : existing.id;
}

type ReusableWindowIdentity = {
  readonly key: "chatId" | "runId";
  readonly type: "chat" | "qiRun";
  readonly value: string;
};

function cfgString(cfg: AppWindow["cfg"] | undefined, key: "chatId" | "runId"): string | null {
  const value = cfg?.[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function singletonWindowId(
  wins: readonly AppWindow[],
  type: AppWindow["type"],
  cfg: AppWindow["cfg"] | undefined,
): string | null {
  if (WIN_TYPES[type].singleton !== true || opensNewWorkbench(type, cfg)) return null;
  return topmostWindowOfType(wins, type)?.id ?? null;
}

function reusableWindowIdentity(
  type: AppWindow["type"],
  cfg: AppWindow["cfg"] | undefined,
): ReusableWindowIdentity | null {
  if (type === "qiRun") {
    const runId = cfgString(cfg, "runId");
    return runId === null ? null : { key: "runId", type, value: runId };
  }
  if (type === "chat") {
    const chatId = cfgString(cfg, "chatId");
    return chatId === null ? null : { key: "chatId", type, value: chatId };
  }
  return null;
}

function reusableWindowId(
  wins: readonly AppWindow[],
  identity: ReusableWindowIdentity,
): string | null {
  return (
    wins.find((win) => win.type === identity.type && win.cfg[identity.key] === identity.value)
      ?.id ?? null
  );
}

function existingAddWindowId(
  wins: readonly AppWindow[],
  type: AppWindow["type"],
  cfg: AppWindow["cfg"] | undefined,
): string | null {
  const singletonId = singletonWindowId(wins, type, cfg);
  if (singletonId !== null) return singletonId;
  const identity = reusableWindowIdentity(type, cfg);
  return identity === null ? null : reusableWindowId(wins, identity);
}

function predictableAddWindowId(
  wins: readonly AppWindow[],
  type: AppWindow["type"],
  cfg: AppWindow["cfg"] | undefined,
  limits: { readonly parallelSessionLimit: number; readonly windowCapacity: number },
): string | null {
  const { parallelSessionLimit, windowCapacity } = limits;
  // The add refuses a hidden type: predicting an id for it would name a window that never exists.
  if (!isWindowTypeOffered(type)) return null;
  const existingId = existingAddWindowId(wins, type, cfg);
  if (existingId !== null) return existingId;
  if (wins.length >= windowCapacity) return null;
  // A further Workbench takes the lowest free slot; past the limit the allocation refuses it.
  if (type === "coding") {
    const slot = lowestFreeWorkbenchSlot(wins, parallelSessionLimit);
    return slot === null ? null : codingWorkbenchWindowId(slot);
  }
  return WIN_TYPES[type].singleton === true ? type : null;
}

export function fitWorkspaceViewToWindows(
  windows: readonly AppWindow[],
  rect: Pick<DOMRect, "width" | "height">,
): View {
  const visible = windows.filter((w) => w.minimized !== true);
  if (visible.length === 0) return { zoom: 1, x: 0, y: 0 };

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const win of visible) {
    minX = Math.min(minX, win.x);
    minY = Math.min(minY, win.y);
    maxX = Math.max(maxX, win.x + win.w);
    maxY = Math.max(maxY, win.y + win.h);
  }

  const padding = 72;
  const contentW = Math.max(1, maxX - minX);
  const contentH = Math.max(1, maxY - minY);
  const availableW = Math.max(1, rect.width - padding * 2);
  const availableH = Math.max(1, rect.height - padding * 2);
  const zoom = clampViewZoom(Math.min(1, availableW / contentW, availableH / contentH));
  const contentCx = minX + contentW / 2;
  const contentCy = minY + contentH / 2;

  return {
    zoom,
    x: Math.round(rect.width / 2 - contentCx * zoom),
    y: Math.round(rect.height / 2 - contentCy * zoom),
  };
}

function prefersReducedCameraMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function easeCamera(t: number): number {
  return 1 - Math.pow(1 - t, 3);
}

function interpolateView(from: View, to: View, progress: number): View {
  return {
    zoom: from.zoom + (to.zoom - from.zoom) * progress,
    x: from.x + (to.x - from.x) * progress,
    y: from.y + (to.y - from.y) * progress,
  };
}

function viewportAtView(rect: Pick<DOMRect, "width" | "height">, view: View): ViewportWorld {
  return viewportOf({ w: rect.width, h: rect.height }, view);
}

function cameraClockNow(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function hasOpenMaximizedWindow(windows: readonly AppWindow[] | null | undefined): boolean {
  return windows?.some((window) => window.max && window.minimized !== true) === true;
}

function fitMaximizedWindowsToView(
  workspace: HTMLElement | null,
  setWins: Dispatch<SetStateAction<AppWindow[] | null>>,
  target: View,
): void {
  const viewport = workspace?.getBoundingClientRect();
  if (viewport === undefined || viewport.width <= 0 || viewport.height <= 0) return;
  const bounds = viewportAtView(viewport, target);
  setWins((current) => (current === null ? current : fitMaximizedWindows(current, bounds)));
}

interface CameraJump {
  readonly target: View;
  readonly effectiveSmoothness: number;
  readonly windows: readonly AppWindow[] | null | undefined;
  readonly workspace: HTMLElement | null;
  readonly animationFrameRef: { current: number | null };
  readonly setView: Dispatch<SetStateAction<View>>;
  readonly setWins: Dispatch<SetStateAction<AppWindow[] | null>>;
}

/**
 * Moves the camera in one step when it may not animate or a maximized window is open. With a
 * maximized window the camera and that window move together: this keeps window actions in view and
 * avoids persisting a different window geometry for every animation frame. False when the caller
 * animates instead.
 */
function jumpCameraWithoutAnimation(jump: CameraJump): boolean {
  const hasMaximizedWindow = hasOpenMaximizedWindow(jump.windows);
  if (!hasMaximizedWindow && supportsCameraAnimation(jump.effectiveSmoothness)) return false;
  if (jump.animationFrameRef.current !== null) {
    window.cancelAnimationFrame(jump.animationFrameRef.current);
    jump.animationFrameRef.current = null;
  }
  if (hasMaximizedWindow) fitMaximizedWindowsToView(jump.workspace, jump.setWins, jump.target);
  jump.setView(jump.target);
  return true;
}

function usePanZoom({
  storageScope,
  layoutLocked,
  isLayoutLocked,
  wsRef,
  view,
  cameraSmoothness,
  winsRef,
  selectionRef,
  setView,
  setWins,
  cameraAnchorOf,
}: UsePanZoomArgs): PanZoomResult {
  const viewRef = useRef<View>(view);
  viewRef.current = view;
  const renderedViewRef = useRef<View>(view);
  renderedViewRef.current = view;
  const pendingViewRef = useRef<View | null>(null);
  const pendingViewSmoothnessScaleRef = useRef(1);
  const pendingViewMinDurationRef = useRef(MIN_CAMERA_ANIMATION_DURATION_MS);
  const frameRef = useRef<number | null>(null);
  const animationFrameRef = useRef<number | null>(null);
  const animationStartRef = useRef<View>(view);
  const animationTargetRef = useRef<View>(view);
  const animationStartedAtRef = useRef<number>(0);
  const viewPersistDebounceRef = useRef<TrailingDebounce | null>(null);
  viewPersistDebounceRef.current ??= createTrailingDebounce(PERSIST_DEBOUNCE_MS);

  const scheduleViewPersist = useCallback((): void => {
    viewPersistDebounceRef.current?.schedule(() =>
      persistList(
        VIEW_LS,
        { ...viewRef.current, anchor: cameraAnchorOf(viewRef.current) },
        storageScope,
      ),
    );
  }, [cameraAnchorOf, storageScope]);

  useEffect(() => {
    if (!layoutLocked) return;
    if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
    if (animationFrameRef.current !== null) window.cancelAnimationFrame(animationFrameRef.current);
    frameRef.current = null;
    animationFrameRef.current = null;
    pendingViewRef.current = null;
    viewRef.current = renderedViewRef.current;
    scheduleViewPersist();
  }, [layoutLocked, scheduleViewPersist]);

  // GEN-PERF-WORKSPACE-004 — flag the workspace host with data-view-active while a
  // wheel/trackpad pan or zoom gesture is in flight so WorkspaceShader can skip its
  // full-screen fbm draw for the gesture (the same suppression the background-pan
  // data-panning attribute already provides). Cleared a short settle after the last
  // view change (mirroring useZoomActive's settle) so the wallpaper resumes.
  const viewActiveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const markViewActive = useCallback((): void => {
    const el = wsRef.current;
    if (el === null) return;
    el.dataset["viewActive"] = "true";
    if (viewActiveTimerRef.current !== null) clearTimeout(viewActiveTimerRef.current);
    viewActiveTimerRef.current = setTimeout(() => {
      viewActiveTimerRef.current = null;
      const host = wsRef.current;
      if (host !== null) delete host.dataset["viewActive"];
    }, VIEW_ACTIVE_SETTLE_MS);
  }, [wsRef]);
  useEffect(
    () => () => {
      if (viewActiveTimerRef.current !== null) clearTimeout(viewActiveTimerRef.current);
    },
    [],
  );

  // Issue #1580 follow-up — keep the live view synchronous through viewRef, but
  // take the durable localStorage write out of the pan/zoom frame path. Even this
  // tiny JSON setItem can contend on weaker Windows/iGPU systems when wheel/pan
  // frames arrive continuously; pagehide/visibility-hidden/unmount still flush the
  // latest value so reload state is not lost.
  useEffect(() => {
    const debounce = viewPersistDebounceRef.current;
    if (debounce === null) return;
    const flushNow = (): void => debounce.flush();
    const flushOnHide = (): void => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden")
        debounce.flush();
    };
    window.addEventListener("pagehide", flushNow);
    document.addEventListener("visibilitychange", flushOnHide);
    return () => {
      window.removeEventListener("pagehide", flushNow);
      document.removeEventListener("visibilitychange", flushOnHide);
      debounce.flush();
    };
  }, []);

  useEffect(
    () => () => {
      if (frameRef.current !== null && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(frameRef.current);
      }
      if (animationFrameRef.current !== null && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(animationFrameRef.current);
      }
    },
    [],
  );

  const animateView = useCallback(
    (target: View, smoothnessScale = 1, minDurationMs = MIN_CAMERA_ANIMATION_DURATION_MS): void => {
      if (isLayoutLocked()) return;
      const effectiveSmoothness = Math.min(100, Math.max(0, cameraSmoothness * smoothnessScale));
      const jumped = jumpCameraWithoutAnimation({
        target,
        effectiveSmoothness,
        windows: winsRef.current,
        workspace: wsRef.current,
        animationFrameRef,
        setView,
        setWins,
      });
      if (jumped) return;

      const durationMs =
        minDurationMs +
        ((MAX_CAMERA_ANIMATION_DURATION_MS - minDurationMs) * effectiveSmoothness) / 100;
      const now = cameraClockNow();
      animationStartRef.current =
        animationFrameRef.current === null
          ? renderedViewRef.current
          : interpolateView(
              animationStartRef.current,
              animationTargetRef.current,
              easeCamera(Math.min(1, (now - animationStartedAtRef.current) / durationMs)),
            );
      animationTargetRef.current = target;
      animationStartedAtRef.current = now;

      if (animationFrameRef.current !== null) return;
      const step = (time: number): void => {
        if (isLayoutLocked()) {
          animationFrameRef.current = null;
          return;
        }
        const progress = Math.min(
          1,
          Math.max(0, (time - animationStartedAtRef.current) / durationMs),
        );
        const eased = easeCamera(progress);
        if (progress >= 1) {
          animationFrameRef.current = null;
          setView(animationTargetRef.current);
          return;
        }
        setView(interpolateView(animationStartRef.current, animationTargetRef.current, eased));
        animationFrameRef.current = window.requestAnimationFrame(step);
      };
      animationFrameRef.current = window.requestAnimationFrame(step);
    },
    [cameraSmoothness, isLayoutLocked, setView, setWins, winsRef, wsRef],
  );

  const settleCameraAnimation = useCallback((): void => {
    if (animationFrameRef.current !== null && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(animationFrameRef.current);
      animationFrameRef.current = null;
      setView(animationTargetRef.current);
      renderedViewRef.current = animationTargetRef.current;
    }
  }, [setView]);

  const queueView = useCallback(
    (next: View | ((current: View) => View), options: QueueViewOptions = {}): void => {
      if (isLayoutLocked()) return;
      const base = pendingViewRef.current ?? viewRef.current;
      const resolved = typeof next === "function" ? next(base) : next;
      const smoothnessScale = options.smoothnessScale ?? 1;
      const minDurationMs = options.minDurationMs ?? MIN_CAMERA_ANIMATION_DURATION_MS;
      viewRef.current = resolved;
      pendingViewRef.current = resolved;
      pendingViewSmoothnessScaleRef.current = smoothnessScale;
      pendingViewMinDurationRef.current = minDurationMs;
      scheduleViewPersist();
      markViewActive();

      if (
        typeof window.requestAnimationFrame !== "function" ||
        typeof window.cancelAnimationFrame !== "function"
      ) {
        pendingViewRef.current = null;
        animateView(resolved, smoothnessScale, minDurationMs);
        return;
      }

      if (frameRef.current !== null) return;
      frameRef.current = window.requestAnimationFrame(() => {
        frameRef.current = null;
        const pending = pendingViewRef.current;
        const pendingSmoothnessScale = pendingViewSmoothnessScaleRef.current;
        const pendingMinDurationMs = pendingViewMinDurationRef.current;
        pendingViewRef.current = null;
        pendingViewSmoothnessScaleRef.current = 1;
        pendingViewMinDurationRef.current = MIN_CAMERA_ANIMATION_DURATION_MS;
        if (pending !== null) animateView(pending, pendingSmoothnessScale, pendingMinDurationMs);
      });
    },
    [animateView, isLayoutLocked, scheduleViewPersist, markViewActive],
  );

  useEffect(() => {
    const el = wsRef.current;
    if (el === null) return;
    const gestureRect = createGestureRectReader(el);
    // Issue #2402 — the wallpaper shader's gesture suppression (data-view-active,
    // GEN-PERF-WORKSPACE-004) must engage for content zoom exactly as for camera zoom.
    const contentZoom = createActiveWindowContentZoom(
      setWins,
      () => winsRef.current,
      () => {
        settleCameraAnimation();
        markViewActive();
      },
    );
    const onWheel = (e: WheelEvent): void => {
      if (routeLockedWorkspaceWheel(e, isLayoutLocked())) return;
      if (e.metaKey || e.ctrlKey) {
        e.preventDefault();
        if (contentZoom.route(e, selectionRef.current)) return;
        const r = gestureRect();
        const v = viewRef.current;
        const delta = normalizeWheelDelta(e);
        const z2 = clampViewZoom(v.zoom * Math.exp(-delta.y * 0.0015));
        const wx = (e.clientX - r.left - v.x) / v.zoom;
        const wy = (e.clientY - r.top - v.y) / v.zoom;
        queueView({
          zoom: z2,
          x: e.clientX - r.left - wx * z2,
          y: e.clientY - r.top - wy * z2,
        });
        return;
      }
      const delta = normalizeWheelDelta(e);
      if (focusedEditorOwnsWheelTarget(e.target)) return;
      if (activeWindowOwnsWheelTarget(e.target, selectionRef.current)) {
        if (scrollTargetCanConsumeWheel(e.target, delta)) return;
        e.preventDefault();
        return;
      }
      e.preventDefault();
      queueView((v) => ({ ...v, x: v.x - delta.x, y: v.y - delta.y }), {
        minDurationMs: 0,
        smoothnessScale: DIRECT_PAN_SMOOTHNESS_SCALE,
      });
    };
    const removeWheelListener = installWorkspaceWheelListener(el, onWheel);
    return (): void => {
      removeWheelListener();
      contentZoom.cancel();
    };
  }, [
    wsRef,
    queueView,
    selectionRef,
    isLayoutLocked,
    setWins,
    winsRef,
    settleCameraAnimation,
    markViewActive,
  ]);

  const rect = useCallback(
    (): DOMRect | null => (wsRef.current === null ? null : wsRef.current.getBoundingClientRect()),
    [wsRef],
  );

  const worldVP = useCallback((): ViewportWorld | null => {
    const r = rect();
    if (r === null) return null;
    return viewportAtView(r, viewRef.current);
  }, [rect]);

  const zoomTo = useCallback(
    (z: number): void => {
      const r = rect();
      if (r === null) return;
      const v = viewRef.current;
      const cx = r.width / 2;
      const cy = r.height / 2;
      const wx = (cx - v.x) / v.zoom;
      const wy = (cy - v.y) / v.zoom;
      const z2 = clampViewZoom(z);
      queueView({ zoom: z2, x: cx - wx * z2, y: cy - wy * z2 });
    },
    [rect, queueView],
  );

  const fitView = useCallback((): void => {
    const r = rect();
    if (r === null) return;
    queueView(fitWorkspaceViewToWindows(winsRef.current, r));
  }, [rect, winsRef, queueView]);

  const resetView = useCallback((): void => queueView({ zoom: 1, x: 0, y: 0 }), [queueView]);
  const panBy = useCallback(
    (dx: number, dy: number): void =>
      queueView((v) => ({ ...v, x: v.x + dx, y: v.y + dy }), {
        minDurationMs: 0,
        smoothnessScale: DIRECT_PAN_SMOOTHNESS_SCALE,
      }),
    [queueView],
  );

  // The camera for another workspace size replaces a gesture still in flight: its target was
  // computed for the previous size. Not a layout change, so a locked layout follows it too.
  const placeView = useCallback(
    (next: View): void => {
      if (next === viewRef.current) return;
      if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
      if (animationFrameRef.current !== null)
        window.cancelAnimationFrame(animationFrameRef.current);
      frameRef.current = null;
      animationFrameRef.current = null;
      pendingViewRef.current = null;
      viewRef.current = next;
      renderedViewRef.current = next;
      setView(next);
    },
    [setView],
  );

  return { viewRef, worldVP, zoomTo, fitView, resetView, panBy, placeView, rect };
}

interface UseHydrateArgs {
  readonly storageScope: string | undefined;
  readonly layout: WorkspaceLayoutTarget;
  readonly worldVP: () => ViewportWorld | null;
  readonly wsRef: RefObject<HTMLElement | null>;
  readonly zc: CurrentRef<number>;
  readonly lastAppliedSerializedRef: CurrentRef<string | null>;
}

interface WorkspaceSnapshot {
  readonly wins: AppWindow[];
  readonly conns: Connection[];
}

interface ServerWorkspaceSnapshot {
  readonly revision: number;
  readonly windows: readonly unknown[];
  readonly connections: readonly unknown[];
}

function snapshotFromRaw(
  windows: readonly unknown[],
  connections: readonly unknown[],
): WorkspaceSnapshot {
  return sanitizePersistedWorkspace(windows, connections, {
    onWindowScanLimitReached: (): void => {
      reportClientDiagnostic(`workspace-state: persisted window scan limit exceeded (${WS_LS})`);
    },
    onConnectionScanLimitReached: (): void => {
      reportClientDiagnostic(
        `workspace-state: persisted connection scan limit exceeded (${CONN_LS})`,
      );
    },
  });
}

function readPersistedArray(key: string): readonly unknown[] {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed;
    reportClientDiagnostic(`workspace-state: local persistence shape invalid (${key})`);
  } catch {
    reportClientDiagnostic(`workspace-state: local persistence parse failed (${key})`);
  }
  return [];
}

function readPersistedWorkspaceSnapshot(storageScope: string | undefined): {
  readonly wins: AppWindow[];
  readonly conns: Connection[];
} {
  return snapshotFromRaw(
    readPersistedArray(workspaceStorageKey(WS_LS, storageScope)),
    readPersistedArray(workspaceStorageKey(CONN_LS, storageScope)),
  );
}

function reportWorkspaceRestoration(
  snapshot: WorkspaceSnapshot,
  storageScope: string | undefined,
): void {
  if (storageScope === undefined) return;
  let activity:
    "workspace-layout-restored" | "workspace-layout-empty" | "workspace-layout-unowned" =
    snapshot.wins.length > 0 ? "workspace-layout-restored" : "workspace-layout-empty";
  try {
    if (
      window.localStorage.getItem(workspaceStorageKey(WS_LS, storageScope)) === null &&
      window.localStorage.getItem(WS_LS) !== null
    )
      activity = "workspace-layout-unowned";
  } catch {
    reportClientDiagnostic("Workspace layout storage is unavailable.", {
      kind: "other",
      errorKind: "unavailable",
    });
  }
  reportClientDiagnostic("Workspace layout restoration settled.", { composerActivity: activity });
}

function workspaceStateEtag(revision: number): string {
  return `"workspace-state-${String(revision)}"`;
}

function revisionFromWorkspaceEtag(value: string | null): number | null {
  const match = /^"workspace-state-(\d+)"$/u.exec(value ?? "");
  if (match === null) return null;
  return Number.parseInt(match[1]!, 10);
}

async function fetchServerWorkspaceSnapshot(
  knownRevision: number,
  storageScope: string | undefined,
): Promise<ServerWorkspaceSnapshot | "unchanged" | null> {
  if (typeof fetch !== "function") return null;
  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    headers["If-None-Match"] = workspaceStateEtag(knownRevision);
    if (storageScope !== undefined) headers["X-Keiko-Workspace-Storage"] = storageScope;
    const response = await sessionRead(WORKSPACE_STATE_API, { headers });
    if (response.status === 304) {
      noteWorkspaceSyncRecovered();
      return "unchanged";
    }
    if (await isWorkspaceStorageChanged(response)) {
      announceWorkspaceStorageChanged(storageScope);
      return null;
    }
    if (!response.ok) {
      surfaceWorkspaceSyncFailure("pull", `failed with status ${String(response.status)}`);
      return null;
    }
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null || !("workspace" in body)) return null;
    const workspace = (body as { readonly workspace?: unknown }).workspace;
    if (typeof workspace !== "object" || workspace === null) return null;
    const record = workspace as Record<string, unknown>;
    if (
      // Number.isFinite, not typeof: a NaN/Infinity revision passes typeof "number"
      // and would poison every monotonic revision comparison downstream.
      !isFiniteRevision(record["revision"]) ||
      !Array.isArray(record["windows"]) ||
      !Array.isArray(record["connections"])
    ) {
      return null;
    }
    noteWorkspaceSyncRecovered();
    return {
      revision: record["revision"],
      windows: record["windows"],
      connections: record["connections"],
    };
  } catch {
    surfaceWorkspaceSyncFailure("pull", "failed (network error)");
    return null;
  }
}

function isFiniteRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

// The fetch keepalive body cap is 64KiB per origin (spec). Use a conservative
// budget so headers + the PUT body together stay under the limit; a keepalive
// request over this budget is rejected by the browser and the final flush is
// silently lost, so we fall back to a normal (non-keepalive) PUT (GEN-PERF-
// PERSISTENCE-005). The server's own hard cap is MAX_WORKSPACE_STATE_BODY_BYTES.
const KEEPALIVE_BODY_BUDGET_BYTES = 60 * 1024;

// Manual UTF-8 byte-length computation for the last-resort path below (no global
// Blob or TextEncoder). Iterates Unicode code points via the string's own iterator —
// which pairs UTF-16 surrogates correctly, so no separate surrogate-pair handling is
// needed here — then sums the UTF-8 byte width per code point (RFC 3629). This
// produces exactly the same count `unescape(encodeURIComponent(body)).length` did,
// including throwing on a lone (unpaired) surrogate: that is invalid UTF-16, and
// `encodeURIComponent` rejects it too, so the replacement fails the same way.
// (typescript:S1874 — unescape/encodeURIComponent-as-byte-length are both deprecated.)
// Exported so tests can exercise this path directly (a pure function of its input)
// instead of stubbing away the global `Blob`/`TextEncoder` to force the fallback.
export function utf8ByteLength(body: string): number {
  let bytes = 0;
  for (const char of body) {
    // Every code point yielded by for..of on a string is non-empty, so codePointAt(0)
    // always returns a value here.
    const codePoint = char.codePointAt(0) as number;
    if (codePoint >= 0xd800 && codePoint <= 0xdfff) {
      throw new URIError("URI malformed");
    }
    if (codePoint <= 0x7f) bytes += 1;
    else if (codePoint <= 0x7ff) bytes += 2;
    else if (codePoint <= 0xffff) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

function serializedBodyByteLength(body: string): number {
  if (typeof Blob === "function") return new Blob([body]).size;
  if (typeof TextEncoder === "function") return new TextEncoder().encode(body).length;
  // Last-resort UTF-8 byte estimate.
  return utf8ByteLength(body);
}

// Exported for tests (GEN-PERF-PERSISTENCE-005). A serialized body over the
// keepalive budget must not be sent with keepalive:true (the browser rejects it and
// the flush is silently lost).
export function keepaliveBodyFitsBudget(body: string): boolean {
  return serializedBodyByteLength(body) <= KEEPALIVE_BODY_BUDGET_BYTES;
}
export const WORKSPACE_KEEPALIVE_BODY_BUDGET_BYTES = KEEPALIVE_BODY_BUDGET_BYTES;
// Reset the overcap counter (tests only).
export function resetWorkspaceKeepaliveOvercapCount(): void {
  workspaceKeepaliveOvercapCount = 0;
}

// Surfaced (not swallowed) when the final flush cannot be delivered — a bounded
// per-origin diagnostic so an oversize/rejected keepalive is observable rather
// than a silent data loss. Never logs body contents (SEC: no secret-shaped
// payloads escape). Counter is process-local and used by the perf/telemetry test.
let workspaceKeepaliveOvercapCount = 0;
export function readWorkspaceKeepaliveOvercapCount(): number {
  return workspaceKeepaliveOvercapCount;
}
function surfaceWorkspaceKeepaliveOvercap(byteLength: number): void {
  workspaceKeepaliveOvercapCount += 1;
  reportClientDiagnostic(
    `workspace-state: keepalive body ${String(byteLength)}B over budget; retrying without keepalive`,
  );
}

export function reportConnectionUnbindFailure(error?: unknown): void {
  reportClientDiagnostic(
    "[keiko] workspace connection unbind callback failed",
    error === undefined
      ? undefined
      : {
          kind: "other",
          correlationId: correlationIdOf(error),
          errorKind: bffRequestErrorKind(error),
          errorEvidence: clientErrorEvidence(error),
        },
  );
}

// Server sync failures were swallowed by bare `catch { return null; }` — network
// errors, non-OK statuses (e.g. a 413 over the server body cap) and malformed
// payloads were indistinguishable and invisible, silently degrading the workspace
// to localStorage-only persistence. Surface ONE bounded, body-free diagnostic
// per outage (re-armed by the next successful exchange, so a recovered-then-broken
// sync warns again) — the same bounded-surface pattern as the keepalive overcap
// above. Never logs snapshot contents. Counter is process-local for tests.
let workspaceSyncFailureCount = 0;
let workspaceSyncFailureSurfaced = false;
export function readWorkspaceSyncFailureCount(): number {
  return workspaceSyncFailureCount;
}
// Reset the sync-failure surface (tests only).
export function resetWorkspaceSyncFailureSurface(): void {
  workspaceSyncFailureCount = 0;
  workspaceSyncFailureSurfaced = false;
}
function surfaceWorkspaceSyncFailure(op: "pull" | "put", detail: string): void {
  workspaceSyncFailureCount += 1;
  if (workspaceSyncFailureSurfaced) return;
  workspaceSyncFailureSurfaced = true;
  reportClientDiagnostic(
    `workspace-state: ${op} ${detail}; workspace changes persist locally until sync recovers`,
  );
}
function noteWorkspaceSyncRecovered(): void {
  workspaceSyncFailureSurfaced = false;
}

function workspaceStorageHeaders(scope: string | undefined): Readonly<Record<string, string>> {
  return scope === undefined ? {} : { "X-Keiko-Workspace-Storage": scope };
}

// Whether a keepalive PUT may carry this body; an over-budget body is surfaced, not dropped silently.
function keepaliveBodyFits(serializedBody: string): boolean {
  const byteLength = serializedBodyByteLength(serializedBody);
  if (byteLength <= KEEPALIVE_BODY_BUDGET_BYTES) return true;
  surfaceWorkspaceKeepaliveOvercap(byteLength);
  return false;
}

async function putServerWorkspaceSnapshot(
  wins: readonly AppWindow[],
  conns: readonly Connection[],
  opts: {
    readonly baseRevision: number;
    readonly signal?: AbortSignal;
    readonly keepalive?: boolean;
    readonly storageScope?: string | undefined;
  },
): Promise<
  | { readonly kind: "ok"; readonly revision: number }
  | { readonly kind: "conflict"; readonly revision: number | null }
  | null
> {
  if (typeof fetch !== "function") return null;
  const serializedBody = JSON.stringify({ windows: wins, connections: conns });
  // GEN-PERF-PERSISTENCE-005 — a keepalive PUT whose body exceeds the 64KiB
  // keepalive cap is rejected by the browser and the flush is lost. If the body
  // is over the keepalive budget, drop keepalive and send a normal PUT (which
  // usually still completes on visibilitychange). Sanitize's data-URL/large-
  // payload dropping upstream keeps this rare; the guard makes it non-silent.
  const keepalive = opts.keepalive === true && keepaliveBodyFits(serializedBody);
  try {
    const response = await fetch(WORKSPACE_STATE_API, {
      method: "PUT",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "If-Match": workspaceStateEtag(opts.baseRevision),
        "X-Keiko-CSRF": "1",
        ...workspaceStorageHeaders(opts.storageScope),
      },
      body: serializedBody,
      // keepalive lets the final flush survive page unload; disabled above when the
      // body is over the keepalive budget. sendBeacon cannot set the required
      // X-Keiko-CSRF header, hence keepalive.
      ...(keepalive ? { keepalive: true } : {}),
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    });
    if (response.status === 412 || response.status === 428) {
      // A revision conflict is a handled concurrency signal (the poll converges),
      // not an outage — and it proves the server is reachable.
      noteWorkspaceSyncRecovered();
      return {
        kind: "conflict",
        revision: revisionFromWorkspaceEtag(response.headers.get("etag")),
      };
    }
    if (await isWorkspaceStorageChanged(response)) {
      announceWorkspaceStorageChanged(opts.storageScope);
      return null;
    }
    if (!response.ok) {
      surfaceWorkspaceSyncFailure("put", `failed with status ${String(response.status)}`);
      return null;
    }
    const body: unknown = await response.json();
    const workspace =
      typeof body === "object" && body !== null && "workspace" in body
        ? (body as { readonly workspace?: unknown }).workspace
        : undefined;
    if (typeof workspace !== "object" || workspace === null) return null;
    const revision = (workspace as Record<string, unknown>)["revision"];
    if (!isFiniteRevision(revision)) return null;
    noteWorkspaceSyncRecovered();
    return { kind: "ok", revision };
  } catch {
    // An aborted PUT is deliberate supersession by a newer snapshot — not a failure.
    if (opts.signal?.aborted !== true) {
      surfaceWorkspaceSyncFailure("put", "failed (network error)");
    }
    return null;
  }
}

// Retry half of the PUT conflict continuation, extracted from the `.then` arrow to keep its
// complexity within the lint ceiling. Re-sends the still-dirty snapshot ONCE through the
// debounce — bounded per serialized snapshot, suppressed after the sync hook unmounted (a late
// PUT would overwrite the next shell's state). Positional ref parameters on purpose: an options
// object would ship its property names un-minified in the first-load bundle, and this exact
// spot once tipped the editor-bundle-size budget by a few dozen gzip bytes.
function scheduleWorkspaceConflictRetry(
  serializedSnapshot: string,
  localDirtyRef: CurrentRef<boolean>,
  serverSyncStoppedRef: CurrentRef<boolean>,
  conflictRetriedSnapshotRef: CurrentRef<string | null>,
  putDebounceRef: CurrentRef<TrailingDebounce | null>,
  runServerPutRef: CurrentRef<(keepalive: boolean) => void>,
): void {
  if (!localDirtyRef.current) return;
  if (serverSyncStoppedRef.current) return;
  if (conflictRetriedSnapshotRef.current === serializedSnapshot) return;
  conflictRetriedSnapshotRef.current = serializedSnapshot;
  putDebounceRef.current?.schedule(() => {
    runServerPutRef.current(false);
  });
}

// Dirty-poll branch of the server pull: the payload stays local-authoritative, but the
// strictly newer server revision is adopted so the pending PUT carries a current If-Match
// (instead of the guaranteed-stale revision 0 every reload with restored windows once
// produced). Newer revision information also RE-ARMS the bounded conflict retry and schedules
// the dirty write — if the PUT and its single retry both conflicted before this poll landed
// (e.g. an intermediary strips ETags), the snapshot would otherwise stay parked until the
// next local mutation. Bounded by the poll: each re-arm requires the revision to advance.
function adoptPolledRevisionWhileDirty(
  revision: number,
  revisionRef: CurrentRef<number>,
  conflictRetriedSnapshotRef: CurrentRef<string | null>,
  putDebounceRef: CurrentRef<TrailingDebounce | null>,
  runServerPutRef: CurrentRef<(keepalive: boolean) => void>,
): void {
  revisionRef.current = revision;
  conflictRetriedSnapshotRef.current = null;
  putDebounceRef.current?.schedule(() => {
    runServerPutRef.current(false);
  });
}

// A stale, lower conflict ETag usually belongs to a delayed PUT response and must not roll the
// client back behind a newer poll. The one legitimate lower value we have to accept is the BFF
// restart shape: the tab still remembers a non-zero workspace revision, the in-memory server store
// restarted at 0, and every PUT conflicts until the client retries against revision 0.
function adoptConflictRevision(
  revision: number | null,
  baseRevision: number,
  revisionRef: CurrentRef<number>,
): void {
  if (revision === null) return;
  if (revision > revisionRef.current) {
    revisionRef.current = revision;
    return;
  }
  if (revision === 0 && baseRevision === revisionRef.current && revisionRef.current > 0) {
    revisionRef.current = 0;
  }
}

function buildServerWorkspaceSnapshot(
  wins: readonly AppWindow[],
  conns: readonly Connection[],
): {
  readonly wins: readonly AppWindow[];
  readonly conns: readonly Connection[];
  readonly serialized: string;
} {
  const persisted = sanitizePersistedWorkspace(wins, conns);
  return {
    wins: persisted.wins,
    conns: persisted.conns,
    serialized: JSON.stringify({ windows: persisted.wins, connections: persisted.conns }),
  };
}

function fitSnapshotMaximized(
  snapshot: WorkspaceSnapshot,
  vp: ViewportWorld | null,
): WorkspaceSnapshot {
  if (vp === null || vp.w <= 0 || vp.h <= 0) return snapshot;
  const wins = fitMaximizedWindows(snapshot.wins, vp);
  if (wins === snapshot.wins) return snapshot;
  reportClientDiagnostic("Workspace maximized geometry fitted to local viewport.", {
    composerActivity: "workspace-viewport-fitted",
  });
  return { ...snapshot, wins };
}

interface WorkspaceLayoutTarget {
  readonly setStoredWins: Dispatch<SetStateAction<AppWindow[] | null>>;
  readonly readStoredWins: () => AppWindow[];
  readonly setConns: Dispatch<SetStateAction<Connection[]>>;
  readonly setParked: (parked: ParkedWorkspace) => void;
  readonly arranger: WorkspaceArranger;
  // Stored windows the interface does not offer, carried into every save (#4887).
  readonly hiddenRef: CurrentRef<WorkspaceLayout>;
}

function reportKeptWindows(hidden: WorkspaceLayout): void {
  if (hidden.wins.length === 0) return;
  reportClientDiagnostic("Stored windows the interface does not offer were kept.", {
    composerActivity: "workspace-hidden-windows-kept",
  });
}

// Applies a persisted layout: its open windows go on the canvas, its parked Chats to the parked
// list. Returns the layout in its persisted order (open, then parked), the shape every later save
// of this state serializes, so the echo guards compare like with like. The layout may come from a
// screen of another size: it is stored as it is and only shown for this one.
function applyPersistedWorkspaceSnapshot(
  snapshot: { readonly wins: AppWindow[]; readonly conns: Connection[] },
  target: WorkspaceLayoutTarget,
  zc: CurrentRef<number>,
  vp: ViewportWorld | null,
): WorkspaceSnapshot {
  const { arranger } = target;
  const { shown, hidden } = splitHiddenWindows(snapshot);
  const kept = keepHiddenWindows(target.hiddenRef.current, hidden);
  target.hiddenRef.current = kept;
  reportKeptWindows(hidden);
  const fitted = fitSnapshotMaximized({ ...shown, wins: arranger.adopt(shown.wins) }, vp);
  zc.current = fitted.wins.reduce((maxZ, win) => Math.max(maxZ, win.z), 1);
  const { open, parked } = splitParkedWorkspace(fitted);
  target.setStoredWins(open.wins);
  target.setConns(open.conns);
  target.setParked(parked);
  arranger.arrange();
  return withHiddenWindows(mergeParkedWorkspace(target.readStoredWins(), open.conns, parked), kept);
}

interface UseParallelLimitParkingArgs {
  readonly wins: readonly AppWindow[] | null;
  readonly parked: ParkedWorkspace;
  readonly parallelSessionLimit: number;
  readonly connsRef: CurrentRef<readonly Connection[]>;
  readonly setWins: Dispatch<SetStateAction<AppWindow[] | null>>;
  readonly setConns: Dispatch<SetStateAction<Connection[]>>;
  readonly setParked: (parked: ParkedWorkspace) => void;
  readonly zc: CurrentRef<number>;
  readonly onTypeLimitRef: CurrentRef<((type: WindowType, limit: number) => void) | undefined>;
}

function applyParkingChange(
  change: NonNullable<ReturnType<typeof parkOverLimit>>,
  args: UseParallelLimitParkingArgs,
): void {
  const { parkedIds, reopened } = change;
  args.setParked(change.parked);
  if (parkedIds.size > 0) {
    args.setWins((current) => current?.filter((win) => !parkedIds.has(win.id)) ?? current);
    args.setConns((current) =>
      current.filter((conn) => !parkedIds.has(conn.a) && !parkedIds.has(conn.b)),
    );
  }
  if (reopened.wins.length === 0) return;
  args.zc.current = reopened.wins.reduce((maxZ, win) => Math.max(maxZ, win.z), args.zc.current);
  args.setWins((current) => {
    if (current === null) return current;
    const open = new Set(current.map((win) => win.id));
    return [...current, ...reopened.wins.filter((win) => !open.has(win.id))];
  });
  args.setConns((current) => [...current, ...reopened.conns]);
}

// Every interactive open is admitted against the parallel-session limit, but a restored or synced
// layout and a limit that arrives lower than the open layout are not opens. Their excess Chats are
// parked (workspaceParking.ts) with the type-limit notice, and reopen on their own once the limit
// leaves room again; none is dropped, and the clipboard never holds them.
function useParallelLimitParking(args: UseParallelLimitParkingArgs): void {
  const { wins, parked, parallelSessionLimit, connsRef, onTypeLimitRef } = args;
  const argsRef = useRef(args);
  argsRef.current = args;
  useEffect(() => {
    if (wins === null) return;
    const parking = parkOverLimit(wins, connsRef.current, parked, parallelSessionLimit);
    const change = parking ?? reopenParked(wins, parked, parallelSessionLimit);
    if (change === null) return;
    applyParkingChange(change, argsRef.current);
    if (change.typeLimitReached !== undefined) {
      onTypeLimitRef.current?.(change.typeLimitReached, parallelSessionLimit);
    }
  }, [connsRef, onTypeLimitRef, parallelSessionLimit, parked, wins]);
}

function useHydrate({
  storageScope,
  layout,
  worldVP,
  wsRef,
  zc,
  lastAppliedSerializedRef,
}: UseHydrateArgs): void {
  useLayoutEffect(() => {
    const el = wsRef.current;
    if (el === null) return;
    // M1 (#532) — no seeded windows on first launch; the empty-state "New window" button
    // in Workspace.tsx and the FAB (+) are always reachable even when `wins` is [].
    // Another storage scope is another workspace: nothing kept goes over.
    layout.hiddenRef.current = NO_HIDDEN_WINDOWS;
    const snapshot = readPersistedWorkspaceSnapshot(storageScope);
    reportWorkspaceRestoration(snapshot, storageScope);
    // GEN-PERF-PERSISTENCE-001 — seed the applied-serialization baseline from the
    // hydrated snapshot so an immediate cross-tab storage event echoing this exact
    // value is recognised as a no-op (before the debounced local persist runs).
    const applied = applyPersistedWorkspaceSnapshot(snapshot, layout, zc, worldVP());
    lastAppliedSerializedRef.current = serializePersistedSnapshot(applied);
  }, [wsRef, worldVP, layout, zc, lastAppliedSerializedRef, storageScope]);
}

interface UseStorageSyncArgs {
  readonly storageScope: string | undefined;
  readonly layout: WorkspaceLayoutTarget;
  readonly worldVP: () => ViewportWorld | null;
  readonly zc: CurrentRef<number>;
  readonly beforeApplyRemote: () => void;
  readonly lastAppliedSerializedRef: CurrentRef<string | null>;
  readonly incomingLayoutRef: CurrentRef<string | null>;
}

// Serialize a persisted snapshot to a stable equality key. Uses the sanitize path
// so the comparison matches exactly what the debounced localStorage write emits.
function serializePersistedSnapshot(snapshot: {
  readonly wins: readonly AppWindow[];
  readonly conns: readonly Connection[];
}): string {
  const sanitized = sanitizePersistedWorkspace(snapshot.wins, snapshot.conns);
  const { shown, hidden } = splitHiddenWindows(sanitized);
  const persisted = withHiddenWindows(shown, hidden);
  return JSON.stringify({
    windows: persisted.wins,
    connections: persisted.conns,
  });
}

function useWorkspaceStorageSync({
  storageScope,
  layout,
  worldVP,
  zc,
  beforeApplyRemote,
  lastAppliedSerializedRef,
  incomingLayoutRef,
}: UseStorageSyncArgs): void {
  useEffect(() => {
    const onStorage = (event: StorageEvent): void => {
      if (event.storageArea !== null && event.storageArea !== window.localStorage) return;
      if (
        event.key !== workspaceStorageKey(WS_LS, storageScope) &&
        event.key !== workspaceStorageKey(CONN_LS, storageScope)
      )
        return;
      const snapshot = readPersistedWorkspaceSnapshot(storageScope);
      // GEN-PERF-PERSISTENCE-001 — a cross-tab storage event unconditionally
      // re-applied the whole snapshot with brand-new object identities (defeating
      // every WindowFrame memo and bumping useLinkRevision) even when the incoming
      // serialized value equalled what is already applied. Skip the re-apply when
      // the sanitized serialization is unchanged.
      const serialized = serializePersistedSnapshot(snapshot);
      if (serialized === lastAppliedSerializedRef.current) return;
      lastAppliedSerializedRef.current = serialized;
      beforeApplyRemote();
      // GEN-PERF-PERSISTENCE-012 (storage path) — a just-applied remote snapshot
      // must not be immediately re-written to localStorage (echoing back exactly
      // what the sibling tab wrote). suppressNextServerPersistRef already guards
      // the server PUT; this guards the localStorage write.
      const applied = applyPersistedWorkspaceSnapshot(snapshot, layout, zc, worldVP());
      // A kept window the sibling left out has to be written back, or a reload loses it (#4887).
      incomingLayoutRef.current =
        layout.hiddenRef.current.wins.length === splitHiddenWindows(snapshot).hidden.wins.length
          ? serializePersistedSnapshot(applied)
          : null;
    };
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("storage", onStorage);
    };
  }, [
    worldVP,
    layout,
    zc,
    beforeApplyRemote,
    lastAppliedSerializedRef,
    incomingLayoutRef,
    storageScope,
  ]);
}

interface WorkspacePullPoller {
  readonly sync: () => void;
  readonly stop: () => void;
  readonly changed: () => void;
}

// A timer never supersedes an owned read. Visibility catch-up is one trailing read;
// local changes keep the fast cadence even when their PUT settles before that read.
class WorkspacePullPolling implements WorkspacePullPoller {
  private stopped = false;
  private pending = false;
  private catchup = false;
  private deferredReported = false;
  private generation = 0;
  private idleCount = 0;
  private intervalMs = WORKSPACE_STATE_POLL_MS;
  private readonly poller: ReturnType<typeof createVisibilityPoller>;

  constructor(
    private readonly pull: () => Promise<boolean>,
    private readonly isDirty: () => boolean,
  ) {
    this.poller = createVisibilityPoller(
      () => {
        void this.refresh();
      },
      () => this.intervalMs,
    );
  }

  private cadence(idle: boolean): void {
    this.idleCount = idle ? this.idleCount + 1 : 0;
    const next =
      idle && this.idleCount >= 2
        ? Math.min(this.intervalMs * 2, WORKSPACE_STATE_IDLE_POLL_MS)
        : WORKSPACE_STATE_POLL_MS;
    if (next === this.intervalMs) return;
    this.intervalMs = next;
    reportClientDiagnostic(
      idle
        ? "Workspace polling slowed while idle."
        : "Workspace polling resumed its active interval.",
      { composerActivity: idle ? "workspace-sync-idle" : "workspace-sync-active" },
    );
    this.poller.reset();
  }
  private async refresh(): Promise<void> {
    if (this.pending) {
      if (!this.deferredReported) {
        this.deferredReported = true;
        reportClientDiagnostic("Workspace polling deferred while a pull is pending.", {
          composerActivity: "workspace-sync-pull-pending",
        });
      }
      return;
    }
    this.pending = true;
    this.catchup = false;
    this.deferredReported = false;
    const startedGeneration = this.generation;
    try {
      const unchanged = await this.pull();
      if (!this.stopped)
        this.cadence(unchanged && !this.isDirty() && startedGeneration === this.generation);
    } finally {
      this.pending = false;
      if (!this.stopped && this.catchup && document.visibilityState !== "hidden")
        void this.refresh();
    }
  }
  readonly sync = (): void => {
    if (document.visibilityState !== "hidden" && this.pending) this.catchup = true;
    this.poller.sync();
  };
  readonly stop = (): void => {
    this.stopped = true;
    this.poller.stop();
  };
  readonly changed = (): void => {
    this.generation += 1;
    this.cadence(false);
  };
}

function preserveRestoredWorkspace(
  serverSnapshot: ServerWorkspaceSnapshot,
  revisionRef: CurrentRef<number>,
  winsRef: CurrentRef<AppWindow[] | null>,
): boolean {
  return (
    revisionRef.current === 0 &&
    serverSnapshot.windows.length === 0 &&
    (winsRef.current?.length ?? 0) > 0
  );
}

interface UseServerSyncArgs {
  readonly storageScope: string | undefined;
  readonly layout: WorkspaceLayoutTarget;
  readonly worldVP: () => ViewportWorld | null;
  readonly wins: AppWindow[] | null;
  readonly conns: readonly Connection[];
  readonly zc: CurrentRef<number>;
  readonly suppressNextPersistRef: CurrentRef<boolean>;
}

function useWorkspaceServerSync({
  storageScope,
  layout,
  worldVP,
  wins,
  conns,
  zc,
  suppressNextPersistRef,
}: UseServerSyncArgs): void {
  const revisionRef = useRef(0);
  const winsRef = useRef<AppWindow[] | null>(wins);
  winsRef.current = wins;
  const connsRef = useRef<readonly Connection[]>(conns);
  connsRef.current = conns;
  const putDebounceRef = useRef<TrailingDebounce | null>(null);
  putDebounceRef.current ??= createTrailingDebounce(PERSIST_DEBOUNCE_MS);
  // Latest runServerPut for the conflict-retry below — a ref (mirroring winsRef) so the
  // debounced retry closure never captures a stale callback and the useCallback deps stay [].
  const runServerPutRef = useRef<(keepalive: boolean) => void>(() => undefined);
  // One conflict retry PER serialized snapshot: a second concurrent writer advancing the
  // revision on every attempt must not chain unbounded retries — the poll and the next local
  // mutation provide further convergence. A NEW snapshot (different serialization) re-arms it.
  const conflictRetriedSnapshotRef = useRef<string | null>(null);
  // True after the sync effect's cleanup ran: a conflict resolving AFTER unmount must not
  // re-arm the debounce, or an SPA navigation could late-PUT the unmounted shell's stale
  // windows over the newly mounted shell's state.
  const serverSyncStoppedRef = useRef(false);
  const putAbortRef = useRef<AbortController | null>(null);
  const localDirtyRef = useRef(false);
  const pullPollerRef = useRef<WorkspacePullPoller | null>(null);
  const lastAcknowledgedSnapshotRef = useRef<string | null>(null);
  if (wins !== null && wins.length > 0 && lastAcknowledgedSnapshotRef.current === null) {
    localDirtyRef.current = true;
  }

  const serverSyncEnabled = typeof navigator === "undefined" || navigator.webdriver !== true;

  // One sanitize+PUT of the LATEST snapshot (read from refs so a debounced/flush run
  // never sends stale geometry). Supersedes any in-flight PUT via AbortController and
  // advances the revision monotonically (issue #1580).
  const runServerPut = useCallback(
    (keepalive: boolean): void => {
      const latestWins = winsRef.current;
      if (latestWins === null) return;
      const kept = withHiddenWindows(
        { wins: latestWins, conns: [...connsRef.current] },
        layout.hiddenRef.current,
      );
      const snapshot = buildServerWorkspaceSnapshot(kept.wins, kept.conns);
      if (snapshot.serialized === lastAcknowledgedSnapshotRef.current) {
        localDirtyRef.current = false;
        return;
      }
      putAbortRef.current?.abort();
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      putAbortRef.current = controller;
      const baseRevision = revisionRef.current;
      void putServerWorkspaceSnapshot(snapshot.wins, snapshot.conns, {
        storageScope,
        baseRevision,
        ...(controller !== null ? { signal: controller.signal } : {}),
        keepalive,
      }).then((result) => {
        if (result?.kind === "conflict") {
          // A 412 is a handled concurrency signal: adopt a usable conflict revision when doing so is
          // safe, and ALWAYS schedule the bounded retry — the send uses the freshest adopted revision
          // at fire time, so a stale, equal, restart-reset, or missing conflict ETag never parks the
          // dirty snapshot. The per-snapshot marker and the unmount guard inside the scheduler bound
          // the attempt; no revision comparison is needed for loop safety.
          adoptConflictRevision(result.revision, baseRevision, revisionRef);
          scheduleWorkspaceConflictRetry(
            snapshot.serialized,
            localDirtyRef,
            serverSyncStoppedRef,
            conflictRetriedSnapshotRef,
            putDebounceRef,
            runServerPutRef,
          );
          return;
        }
        if (result?.kind !== "ok") return;
        lastAcknowledgedSnapshotRef.current = snapshot.serialized;
        localDirtyRef.current = false;
        // An acknowledged save ends the conflict sequence: re-arm the one-retry cap so a LATER
        // conflict of the same serialization (state B, then back to byte-identical A) gets its
        // retry instead of being parked by a marker from a long-finished sequence.
        conflictRetriedSnapshotRef.current = null;
        if (result.revision > revisionRef.current) revisionRef.current = result.revision;
      });
    },
    [storageScope, layout],
  );
  runServerPutRef.current = runServerPut;

  const applyServerSnapshot = useCallback(
    (serverSnapshot: ServerWorkspaceSnapshot): void => {
      const snapshot = snapshotFromRaw(serverSnapshot.windows, serverSnapshot.connections);
      localDirtyRef.current = false;
      if (serverSnapshot.revision > revisionRef.current) {
        revisionRef.current = serverSnapshot.revision;
      }
      suppressNextPersistRef.current = true;
      const fitted = applyPersistedWorkspaceSnapshot(snapshot, layout, zc, worldVP());
      // A local viewport adaptation is presentation, not a new shared-layout mutation.
      lastAcknowledgedSnapshotRef.current = serializePersistedSnapshot(fitted);
    },
    [worldVP, layout, zc, suppressNextPersistRef],
  );

  useEffect(() => {
    if (!serverSyncEnabled) return;
    let stopped = false;
    const pull = async (): Promise<boolean> => {
      const serverSnapshot = await fetchServerWorkspaceSnapshot(revisionRef.current, storageScope);
      if (stopped || serverSnapshot === null) return false;
      if (serverSnapshot === "unchanged") return true;
      if (serverSnapshot.revision <= revisionRef.current) return true;
      if (preserveRestoredWorkspace(serverSnapshot, revisionRef, winsRef)) {
        return false;
      }
      if (localDirtyRef.current) {
        adoptPolledRevisionWhileDirty(
          serverSnapshot.revision,
          revisionRef,
          conflictRetriedSnapshotRef,
          putDebounceRef,
          runServerPutRef,
        );
        return false;
      }
      applyServerSnapshot(serverSnapshot);
      return false;
    };
    const poller = new WorkspacePullPolling(pull, () => localDirtyRef.current);
    pullPollerRef.current = poller;
    poller.sync();
    document.addEventListener("visibilitychange", poller.sync);
    return () => {
      stopped = true;
      pullPollerRef.current = null;
      poller.stop();
      document.removeEventListener("visibilitychange", poller.sync);
    };
  }, [applyServerSnapshot, serverSyncEnabled, storageScope]);

  // Debounced server PUT (issue #1580): an uncoalesced drag previously fired one
  // full-snapshot PUT per pointer frame. The echo-suppression flag is consumed
  // SYNCHRONOUSLY here so a snapshot just applied from server/storage is never
  // echoed back; the actual PUT is deferred to the trailing flush.
  useEffect(() => {
    if (!serverSyncEnabled) return;
    if (wins === null) return;
    if (suppressNextPersistRef.current) {
      suppressNextPersistRef.current = false;
      return;
    }
    const kept = withHiddenWindows({ wins, conns: [...conns] }, layout.hiddenRef.current);
    const snapshot = buildServerWorkspaceSnapshot(kept.wins, kept.conns);
    if (lastAcknowledgedSnapshotRef.current === null && wins.length === 0 && conns.length === 0) {
      lastAcknowledgedSnapshotRef.current = snapshot.serialized;
      localDirtyRef.current = false;
      return;
    }
    if (snapshot.serialized === lastAcknowledgedSnapshotRef.current) {
      localDirtyRef.current = false;
      return;
    }
    localDirtyRef.current = true;
    pullPollerRef.current?.changed();
    putDebounceRef.current?.schedule(() => runServerPut(false));
  }, [wins, conns, suppressNextPersistRef, serverSyncEnabled, runServerPut, layout]);

  // Guarantee the final snapshot reaches the server even if the tab closes during a
  // gesture: cancel the pending debounce and send one keepalive PUT on unload, and
  // flush any pending PUT on unmount.
  useEffect(() => {
    if (!serverSyncEnabled) return;
    serverSyncStoppedRef.current = false;
    const debounce = putDebounceRef.current;
    const flushKeepalive = (): void => {
      debounce?.cancel();
      runServerPut(true);
    };
    const onHide = (): void => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden")
        flushKeepalive();
    };
    window.addEventListener("pagehide", flushKeepalive);
    document.addEventListener("visibilitychange", onHide);
    return () => {
      // Stop BEFORE the final flush: the flush itself is the deliberate last write, but a
      // conflict resolving after this cleanup must not re-arm the debounce (see
      // serverSyncStoppedRef above).
      serverSyncStoppedRef.current = true;
      window.removeEventListener("pagehide", flushKeepalive);
      document.removeEventListener("visibilitychange", onHide);
      debounce?.flush();
    };
  }, [serverSyncEnabled, runServerPut]);
}

interface SnapChordActions {
  readonly setSnap: (zone: SnapZone | null) => void;
  readonly commitSnap: (id: string) => void;
}

interface UseKeyboardArgs {
  readonly isLayoutLocked: () => boolean;
  readonly setWins: Dispatch<SetStateAction<AppWindow[] | null>>;
  readonly rect: () => DOMRect | null;
  readonly cancelConnectRef: CurrentRef<() => void>;
  // GEN-UI-KEYBOARD-009 — the snap actions the keyboard snap chords drive. Held in
  // a ref because the snap actions are assembled after this hook is called; the ref
  // is populated in the same render before any keydown can fire.
  readonly snapRef: CurrentRef<SnapChordActions | null>;
}

// GEN-UI-KEYBOARD-009 — the keyboard equivalent of an edge/quadrant drag snap.
// Cmd/Ctrl+Alt+Arrow snaps the focused window to a half/maximized region using the
// exact same api.setSnap → api.commitSnap path a pointer drag arms, so the snapped
// geometry (and the maximize/restore prev snapshot) is identical. Left/Right tile
// to that half; Up maximizes. Down is intentionally unbound (no lower snap zone).
const SNAP_ARROW_ZONES: Readonly<Record<string, SnapZone | null>> = {
  ArrowLeft: "left",
  ArrowRight: "right",
  ArrowUp: "maxi",
  ArrowDown: null,
};

function handleSnapChord(snap: SnapChordActions, zone: SnapZone, targetId: string): void {
  snap.setSnap(zone);
  snap.commitSnap(targetId);
}

// Audit C296 — the content-zoom chord matches event.code, not event.key: macOS
// Option composes characters (Option+- yields "–", Option+0 yields "º"), so a
// key-based comparison would make the alt chord unmatchable on Macs — the same
// trap audit C125 fixed in useKeyboardShortcuts. Maps to the logical key that
// nextContentZoom understands.
const CONTENT_ZOOM_CODES: Readonly<Record<string, string>> = {
  Equal: "=",
  NumpadAdd: "+",
  Minus: "-",
  NumpadSubtract: "-",
  Digit0: "0",
  Numpad0: "0",
};

// GEN-UI-KEYBOARD-006 — pick the window a keyboard chord acts on: the window that
// currently holds focus (targetId) when it resolves to a live, non-minimized
// window; otherwise the topZ frontmost window as the tiebreak. The caller passes
// targetId=null when focus is outside every window, in which case this returns
// null and the chord is a no-op.
function chordTargetWindow(ws: readonly AppWindow[], targetId: string | null): AppWindow | null {
  if (targetId !== null) {
    const focused = ws.find((w) => w.id === targetId);
    return focused !== undefined && focused.minimized !== true ? focused : null;
  }
  return topZ(ws);
}

function handleContentZoomKey(
  setWins: Dispatch<SetStateAction<AppWindow[] | null>>,
  key: string,
  targetId: string | null,
): void {
  setWins((ws) => {
    if (ws === null || ws.length === 0) return ws;
    const target = chordTargetWindow(ws, targetId);
    if (target === null) return ws;
    const z = nextContentZoom(target.zoom ?? 1, key);
    return ws.map((w) => (w.id === target.id ? { ...w, zoom: z } : w));
  });
}

function handleArrowKey(
  setWins: Dispatch<SetStateAction<AppWindow[] | null>>,
  rect: DOMRect,
  arrow: ArrowState,
  size: boolean,
  targetId: string | null,
): void {
  setWins((ws) => {
    if (ws === null || ws.length === 0) return ws;
    const target = chordTargetWindow(ws, targetId);
    if (target === null) return ws;
    const next = size ? applyArrowResize(target, rect, arrow) : applyArrowMove(target, rect, arrow);
    return ws.map((w) => (w.id === target.id ? { ...w, ...next, max: false } : w));
  });
}

// S3776 — the content-zoom chord's guard condition is split from its action so the
// keydown dispatcher below stays a flat sequence of early returns; the compound
// boolean and the nested "only act with a live target" check live here instead.
function isContentZoomChord(e: KeyboardEvent, zoomKey: string | undefined): zoomKey is string {
  return (e.metaKey || e.ctrlKey) && e.altKey && zoomKey !== undefined;
}

function runContentZoomChord(
  e: KeyboardEvent,
  setWins: Dispatch<SetStateAction<AppWindow[] | null>>,
  zoomKey: string,
  targetId: string | null,
): void {
  e.preventDefault();
  if (targetId !== null) handleContentZoomKey(setWins, zoomKey, targetId);
}

// GEN-UI-KEYBOARD-009 sibling — the snap chord's guard and its action (zone lookup +
// the nested "only commit with a live snap + target" check), split out for the same
// reason as isContentZoomChord/runContentZoomChord above.
function isSnapChord(e: KeyboardEvent): boolean {
  return (e.metaKey || e.ctrlKey) && e.altKey;
}

function runSnapChordKey(
  e: KeyboardEvent,
  snapRef: CurrentRef<SnapChordActions | null>,
  targetId: string | null,
): void {
  // ArrowDown maps to null (no lower snap zone); an unmapped key is undefined.
  const zone = SNAP_ARROW_ZONES[e.key];
  e.preventDefault();
  const snap = snapRef.current;
  if (zone != null && snap !== null && targetId !== null) {
    handleSnapChord(snap, zone, targetId);
  }
}

function isArrowChordActive(e: KeyboardEvent): boolean {
  return e.metaKey || e.ctrlKey || e.altKey;
}

function runArrowChordKey(
  e: KeyboardEvent,
  setWins: Dispatch<SetStateAction<AppWindow[] | null>>,
  rect: () => DOMRect | null,
  targetId: string | null,
): void {
  const size = e.altKey;
  e.preventDefault();
  if (targetId === null) return;
  const r = rect();
  if (r === null) return;
  handleArrowKey(setWins, r, { key: e.key, shift: e.shiftKey }, size, targetId);
}

// Geometry chords need an unlocked layout, an arrow key and room for more than the front window.
function geometryChordApplies(
  e: KeyboardEvent,
  isLayoutLocked: UseKeyboardArgs["isLayoutLocked"],
  rect: UseKeyboardArgs["rect"],
): boolean {
  if (isLayoutLocked() || !e.key.startsWith("Arrow")) return false;
  const bounds = rect();
  return bounds === null || !fitsFrontWindow({ w: bounds.width, h: bounds.height });
}

function useKeyboardCtrls({
  setWins,
  rect,
  cancelConnectRef,
  snapRef,
  isLayoutLocked,
}: UseKeyboardArgs): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      // Escape must cancel an in-flight connect even when focus sits in a form
      // field (e.g. the chat composer) — the form-field guard below otherwise
      // swallows the cancel. cancelConnect is a no-op when no connect is
      // active, so other Escape consumers stay unaffected (audit C298).
      if (e.key === "Escape") {
        cancelConnectRef.current();
        return;
      }
      // Audit — the window geometry chords share Alt+Arrow with the editor tab strip's
      // reorder/move-to-pane handler (`handleAltArrowTabKey` in EditorWidget.tsx), so ONE Alt+Left
      // press both reordered the tab AND resized the editor window a step — and persisted the new
      // geometry. This window-level listener is the LAST stop in the bubble path, which makes it
      // the layer that owns the collision: a surface that has already consumed the chord marks the
      // event handled via preventDefault, and a geometry chord must never act on a key the focused
      // surface owns. Honouring `defaultPrevented` fixes the whole class (the Files/Project tree
      // arrow navigation had the same double-action), not just the editor tab strip.
      if (e.defaultPrevented) return;
      if (isFormField(document.activeElement)) return;
      // GEN-UI-KEYBOARD-006 — every geometry/content chord now acts on the window
      // that currently holds focus, not the topmost window regardless of focus.
      // `null` means focus is outside any window, in which case the chord no-ops
      // (it must never silently mutate a window the user is not operating).
      const targetId = focusedWindowId();
      // Audit C296 — plain Cmd/Ctrl+Plus/Minus/0 used to be preventDefault'ed
      // app-wide, hijacking the browser's page zoom (the primary text-scaling
      // tool, WCAG 1.4.4) for a single-window content zoom. Content zoom now
      // requires Alt as well (consistent with Alt = resize on the arrow chords);
      // the browser chords pass through untouched.
      const zoomKey = CONTENT_ZOOM_CODES[e.code];
      if (isContentZoomChord(e, zoomKey)) {
        runContentZoomChord(e, setWins, zoomKey, targetId);
        return;
      }
      if (!geometryChordApplies(e, isLayoutLocked, rect)) return;
      // GEN-UI-KEYBOARD-009 — Cmd/Ctrl+Alt+Arrow snaps the focused window to a
      // half/maximized region (the keyboard equivalent of an edge/quadrant drag
      // snap). Checked before the move/resize branch below because it shares the
      // Alt modifier with resize; it wins only when Cmd/Ctrl is also held.
      if (isSnapChord(e)) {
        runSnapChordKey(e, snapRef, targetId);
        return;
      }
      // Cmd/Ctrl+Arrow and Alt+Arrow move the caret or a line in a text surface (#75), also in one
      // that is no form field, as the code editor's is.
      if (!isArrowChordActive(e) || textSurfaceFocused()) return;
      runArrowChordKey(e, setWins, rect, targetId);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  }, [setWins, rect, cancelConnectRef, snapRef, isLayoutLocked]);
}

// Exported for tests. Maximized windows track the viewport exactly; floating
// windows are clamped so at least a 120px-wide strip of the title bar (38px
// tall) stays inside the visible workspace — the same margins as the drag
// clamp in WindowFrame (audit C132). A workspace resize never clamps: it scales
// the arrangement as a whole (workspaceArrangement.ts, #4587, #4756).
export function fitWindowToViewport(w: AppWindow, vp: ViewportWorld): AppWindow {
  if (w.max) {
    if (w.x === vp.x && w.y === vp.y && w.w === vp.w && w.h === vp.h) return w;
    return { ...w, x: vp.x, y: vp.y, w: vp.w, h: vp.h };
  }
  const { x, y } = clampWorkspaceWindowOrigin(w, vp);
  return x === w.x && y === w.y ? w : { ...w, x, y };
}

// Exported for tests (audit GEN-PERF-WORKSPACE-001). fitWindowToViewport already
// identity-preserves per unchanged window, but a plain `.map` still allocates a
// new array on every ResizeObserver tick — so a no-op resize committed a fresh
// `wins` identity, re-rendering the whole shell and re-firing the persist chain.
// Return the ORIGINAL array when no element changed identity so React bails the
// state update entirely (true no-op resize).
export function fitWindowsToViewport(
  wins: readonly AppWindow[],
  vp: ViewportWorld,
): readonly AppWindow[] {
  const next = wins.map((w) => fitWindowToViewport(w, vp));
  return next.every((w, i) => w === wins[i]) ? wins : next;
}

function fitMaximizedWindows(windows: AppWindow[], viewport: ViewportWorld): AppWindow[] {
  const next = windows.map((window) =>
    window.max ? fitWindowToViewport(window, viewport) : window,
  );
  return next.every((window, index) => window === windows[index]) ? windows : next;
}

function useConnectionPrune(
  wins: AppWindow[] | null,
  setConns: Dispatch<SetStateAction<Connection[]>>,
  setParked: Dispatch<SetStateAction<ParkedWorkspace>>,
): void {
  useEffect(() => {
    if (wins === null) return;
    const windowIds = new Set(wins.map((win) => win.id));
    setConns((cs) => {
      const filtered = cs.filter((c) => windowIds.has(c.a) && windowIds.has(c.b));
      return filtered.length === cs.length ? cs : filtered;
    });
    // A parked Chat's edges are pruned the same way: a peer that left the canvas takes them along.
    setParked((current) => pruneParkedConnections(current, wins));
  }, [wins, setConns, setParked]);
}

// Epic #532 — optional Files↔Chat scope-binding callbacks. The composition root (AppShell) wires
// these to the active chat's connectedScopes so a relationship edge grounds the chat against a folder.
// Epic #189 Slice 3 M3 — optional Connector↔Chat scope-binding callbacks. The composition root
// (AppShell) wires these to the active chat's localKnowledgeScopes.
// Release 0.2.0 — bind callbacks return whether the bind was ACCEPTED; `false` (source limit
// reached or persistence failed) vetoes the edge so no dangling ungrounded edge is drawn.
export interface UseWorkspaceOptions extends Pick<
  ConnectArgs,
  | "onScopeBind"
  | "onScopeUnbind"
  | "onConnectorBind"
  | "onConnectorUnbind"
  | "onGitChangeBind"
  | "onGitChangeUnbind"
> {
  readonly storageScope?: string | undefined;
  readonly cameraSmoothness?: number | undefined;
  readonly onWindowLimitReached?: ((limit: number) => void) | undefined;
  readonly onPanelClosed?: ((panel: AppWindow) => void) | undefined;
  /** The parallel-session limit refused a new window of a limited type (`parallelLimited`). */
  readonly onWindowTypeLimitReached?:
    ((type: WindowType, limit: number, cfg?: AppWindow["cfg"]) => void) | undefined;
  /** How many Chats and Coding Workbenches may be open at once (`/api/health`, default 5). */
  readonly parallelSessionLimit?: number | undefined;
}

// S3776 — closeWithTeardown's per-connection unbind logic (below) used to run inside a
// `for` loop inside an `if`, so every ternary/`??`/guard inside it paid double nesting.
// Extracting the per-connection work into its own function resets that nesting to zero;
// the helpers below match the three independent derivations closeWithTeardown made
// inline (the other endpoint, the chat window id, and the Files↔Chat unbind scope).
function connectionOtherEndpoint(conn: Connection, closedWindowId: string): string | null {
  if (conn.a === closedWindowId) return conn.b;
  if (conn.b === closedWindowId) return conn.a;
  return null;
}

// Release 0.2.0 — prefer the bind-time snapshot on the Connection: the window's current
// cfg may have moved on (Files window navigated elsewhere, another capsule selected) and
// re-deriving from it would unbind the WRONG source. cfg-derivation remains the fallback
// for edges persisted before the snapshot fields existed.
function connectionChatWindowId(conn: Connection, win: AppWindow, other: AppWindow): string | null {
  if (conn.boundChatWindowId !== undefined) return conn.boundChatWindowId;
  if (win.type === "chat") return win.id;
  if (other.type === "chat") return other.id;
  return null;
}

function acknowledgedConnection(conn: Connection, scope: ChatConnectedScope): Connection {
  const next = { ...conn, boundScopeKind: scope.kind };
  delete next.boundScopeElided;
  delete next.boundRelativePath;
  next.boundScopeFingerprint = connectedScopeFingerprint(scope);
  if (scope.root !== undefined) next.boundRoot = scope.root;
  else delete next.boundRoot;
  if (scope.relativePaths[0] !== undefined) next.boundRelativePath = scope.relativePaths[0];
  return next;
}

function canonicalFilesWindow(
  window: AppWindow,
  connection: Connection,
  scope: ChatConnectedScope,
  requested: ChatConnectedScope,
): AppWindow {
  if (window.type !== "files" || (window.id !== connection.a && window.id !== connection.b))
    return window;
  const current = filesVisibleScope(window, 0);
  if (current === null || scope.root === undefined || !isScopeConnected([current], requested))
    return window;
  const cfg = { ...window.cfg };
  // The request carries the normalized `/` spelling while the window keeps the native one (`C:\`
  // on Windows), so the roots are compared by connected-scope identity, not as strings (#4068).
  const requestedIdentity = chatConnectedScopeIdentity(requested);
  for (const key of ["root", "resolvedRoot", "selectionRoot"]) {
    const value = cfg[key];
    if (
      typeof value === "string" &&
      chatConnectedScopeIdentity({ ...requested, root: value }) === requestedIdentity
    )
      cfg[key] = scope.root;
  }
  return { ...window, cfg };
}

function connectionOtherWindow(
  conn: Connection,
  closedWindowId: string,
  winsById: ReadonlyMap<string, AppWindow>,
): AppWindow | null {
  const otherId = connectionOtherEndpoint(conn, closedWindowId);
  return otherId === null ? null : (winsById.get(otherId) ?? null);
}

function addGitChangeTeardown(
  results: Promise<boolean>[],
  chatWindowId: string,
  relationshipId: string | null,
  target: ChatUnbindTarget | undefined,
  unbindGitChangeScope: (
    chatWindowId: string,
    relationshipId: string,
    target?: ChatUnbindTarget,
  ) => boolean | Promise<boolean>,
): void {
  if (relationshipId === null) return;
  results.push(Promise.resolve(unbindGitChangeScope(chatWindowId, relationshipId, target)));
}

// Runs a connection's teardown at most once across OVERLAPPING close operations:
// a second caller reaching the same edge while the first is still in flight
// awaits that result instead of issuing a duplicate server-side unbind. The
// entry is dropped once it settles, so a later, genuinely new close still runs.
function teardownConnectionOnce(
  inFlight: Map<string, Promise<boolean>>,
  conn: Connection,
  run: () => Promise<boolean>,
): Promise<boolean> {
  const existing = inFlight.get(conn.id);
  if (existing !== undefined) return existing;
  const started = run().finally(() => {
    inFlight.delete(conn.id);
  });
  inFlight.set(conn.id, started);
  return started;
}

// One teardown per connection for a batch close: both endpoints of the same
// edge can be in the batch, and every one of them reads the same pre-close
// snapshot, so without this the edge's server-side unbind would run twice.
function batchConnectionTeardowns(
  targets: readonly string[],
  connsByEndpoint: ReadonlyMap<string, readonly Connection[]>,
): readonly { readonly conn: Connection; readonly ownerId: string }[] {
  const byConnection = new Map<string, { conn: Connection; ownerId: string }>();
  for (const id of targets) {
    for (const conn of connsByEndpoint.get(id) ?? []) {
      if (!byConnection.has(conn.id)) byConnection.set(conn.id, { conn, ownerId: id });
    }
  }
  return [...byConnection.values()];
}

// A refused edge blocks only the batch endpoints that belong to it; the rest of
// the batch still closes.
function refusedTeardownEndpoints(
  outcomes: readonly { readonly conn: Connection; readonly accepted: boolean }[],
  targets: ReadonlySet<string>,
): ReadonlySet<string> {
  const refused = new Set<string>();
  for (const { conn, accepted } of outcomes) {
    if (accepted) continue;
    if (targets.has(conn.a)) refused.add(conn.a);
    if (targets.has(conn.b)) refused.add(conn.b);
  }
  return refused;
}

async function unbindClosedWindowConnection(
  closedWindowId: string,
  closedWin: AppWindow,
  conn: Connection,
  winsById: ReadonlyMap<string, AppWindow>,
  unbindScope: NonNullable<UseWorkspaceOptions["onScopeUnbind"]>,
  unbindConnectorScope: (
    chatWindowId: string,
    scope: ChatConnectorSelection,
    target?: ChatUnbindTarget,
  ) => boolean | Promise<boolean>,
  unbindGitChangeScope: (
    chatWindowId: string,
    relationshipId: string,
    target?: ChatUnbindTarget,
  ) => boolean | Promise<boolean>,
): Promise<boolean> {
  const other = connectionOtherWindow(conn, closedWindowId, winsById);
  if (other === null) return true;
  const chatWindowId = connectionChatWindowId(conn, closedWin, other);
  const chatWindow = chatWindowId === closedWin.id ? closedWin : winsById.get(chatWindowId ?? "");
  const target = chatUnbindTarget(chatWindow);
  const scope = connectionTeardownScope(conn, closedWin, other);
  const connectorScope = boundConnectorScopeOf(conn) ?? connectorChatBind(closedWin, other);
  const gitChangeRelationshipId = boundGitChangeRelationshipIdOf(conn);
  if (chatWindowId === null) return true;
  try {
    const results: Promise<boolean>[] = [];
    if (scope !== null)
      results.push(Promise.resolve(unbindScope(chatWindowId, scope, target, conn.id)));
    if (connectorScope !== null) {
      results.push(Promise.resolve(unbindConnectorScope(chatWindowId, connectorScope, target)));
    }
    addGitChangeTeardown(
      results,
      chatWindowId,
      gitChangeRelationshipId,
      target,
      unbindGitChangeScope,
    );
    return (await Promise.all(results)).every(Boolean);
  } catch (error) {
    reportConnectionUnbindFailure(error);
    return false;
  }
}

// A fresh claim lives in the local layout while the Workbench host and its paired draft load.
// The committed claim or exact dismissal clears this transient reference.
function usePendingHandoffUnloadGuard(winsRef: RefObject<AppWindow[]>): void {
  const hasPendingHandoff = useCallback(
    (): boolean =>
      winsRef.current.some(
        (win) =>
          windowCloseReviewKey(win) !== undefined &&
          chatHandoffReferenceOf(win.cfg["taskSeedPendingReference"]) !== undefined,
      ),
    [winsRef],
  );
  useBeforeDraftUnload(hasPendingHandoff);
}

export function useWorkspace(
  wsRef: RefObject<HTMLElement | null>,
  opts: UseWorkspaceOptions = {},
): UseWorkspaceResult {
  const inheritedStorageScope = useContext(WorkspaceStorageScopeContext);
  const storageScope = opts.storageScope ?? inheritedStorageScope;
  const windowState = useWorkspaceWindowState();
  usePendingHandoffUnloadGuard(windowState.winsRef);
  const { wins, setWins, winsReadyRef, winsRef, storedWins, setStoredWins, readStoredWins } =
    windowState;
  const [selection, setSelection] = useState<WorkspaceUiSelectionState>({
    focusedWindowId: null,
    selectedWindowIds: [],
  });
  const [snapPrev, setSnapPrev] = useState<SnapPrev | null>(null);
  const clearLayoutInteraction = useCallback((): void => {
    setSelection((current) => ({ ...current, selectedWindowIds: [] }));
    setSnapPrev(null);
  }, []);
  const { layoutLocked, isLayoutLocked, toggleLayoutLock } =
    useWorkspaceLayoutLock(clearLayoutInteraction);
  const [palOpen, setPalOpen] = useState(false);
  const [conns, setConns] = useState<Connection[]>([]);
  // Chats over the parallel-session limit, waiting off the canvas (workspaceParking.ts).
  const [parked, setParked] = useState<ParkedWorkspace>(NO_PARKED_WORKSPACE);
  const parkedRef = useRef(parked);
  parkedRef.current = parked;
  const [connecting, setConnecting] = useState<ConnectingState | null>(null);
  const [connectionOutcome, setConnectionOutcome] = useState<ConnectionOutcome>();
  const [restoredView] = useState<RestoredView>(() => readRestoredView(storageScope));
  const [view, setView] = useState<View>(restoredView.view);
  const camera = useWorkspaceCamera(restoredView.anchored);
  // Issue #1580 — destructure the optional scope-bind callbacks so the memoized
  // action factories below depend on their (stable) identities rather than on the
  // `opts` object, which defaults to a fresh `{}` every render and would otherwise
  // re-create the whole api each frame and defeat memoization.
  const {
    cameraSmoothness = 0,
    onScopeBind,
    onScopeUnbind,
    onConnectorBind,
    onConnectorUnbind,
    onGitChangeBind,
    onGitChangeUnbind,
    onWindowLimitReached,
    onWindowTypeLimitReached,
    parallelSessionLimit = DEFAULT_PARALLEL_SESSION_LIMIT,
  } = opts;
  // GEN-PERF-RENDER-001 — route the optional scope-bind callbacks through refs so the
  // connectActions/api memos never rebind when a parent (AppShell) passes NEW callback
  // identities per render (its scope-bind callbacks depend on the whole `session`,
  // which changes on every keystroke/SSE token). The stable wrappers below read the
  // live callback each call, preserving behaviour (`?? true` on bind, no-op on unbind
  // when the underlying callback is absent) while keeping api referentially stable.
  const onScopeBindRef = useRef(onScopeBind);
  onScopeBindRef.current = onScopeBind;
  const onScopeUnbindRef = useRef(onScopeUnbind);
  onScopeUnbindRef.current = onScopeUnbind;
  const onConnectorBindRef = useRef(onConnectorBind);
  onConnectorBindRef.current = onConnectorBind;
  const onConnectorUnbindRef = useRef(onConnectorUnbind);
  onConnectorUnbindRef.current = onConnectorUnbind;
  const onGitChangeBindRef = useRef(onGitChangeBind);
  onGitChangeBindRef.current = onGitChangeBind;
  const onGitChangeUnbindRef = useRef(onGitChangeUnbind);
  onGitChangeUnbindRef.current = onGitChangeUnbind;
  const onWindowLimitReachedRef = useRef(onWindowLimitReached);
  onWindowLimitReachedRef.current = onWindowLimitReached;
  const onWindowTypeLimitReachedRef = useRef(onWindowTypeLimitReached);
  onWindowTypeLimitReachedRef.current = onWindowTypeLimitReached;
  const parallelSessionLimitRef = useRef(parallelSessionLimit);
  parallelSessionLimitRef.current = parallelSessionLimit;
  const stableScopeBind = useCallback(
    (
      chatWindowId: string,
      scope: ChatConnectedScope,
      target?: ChatBindingTarget,
    ): FilesScopeBindReply | Promise<FilesScopeBindReply> =>
      onScopeBindRef.current?.(chatWindowId, scope, target) ?? true,
    [],
  );
  const stableScopeUnbind = useCallback(
    (
      chatWindowId: string,
      scope: ChatConnectedScope,
      target?: ChatUnbindTarget,
      connectionId?: string,
    ): boolean | Promise<boolean> =>
      onScopeUnbindRef.current?.(chatWindowId, scope, target, connectionId) ?? true,
    [],
  );
  const stableConnectorBind = useCallback(
    (
      chatWindowId: string,
      scope: ChatConnectorSelection,
      target?: ChatBindingTarget,
    ): boolean | Promise<boolean> =>
      onConnectorBindRef.current?.(chatWindowId, scope, target) ?? !("podId" in scope),
    [],
  );
  const stableConnectorUnbind = useCallback(
    (
      chatWindowId: string,
      scope: ChatConnectorSelection,
      target?: ChatUnbindTarget,
    ): boolean | Promise<boolean> =>
      onConnectorUnbindRef.current?.(chatWindowId, scope, target) ?? !("podId" in scope),
    [],
  );
  const stableGitChangeBind = useCallback(
    (
      chatWindowId: string,
      selection: GitChangeBindSelection,
      target?: ChatBindingTarget,
    ): ChatGitChangeScope | false | null | Promise<ChatGitChangeScope | false | null> =>
      onGitChangeBindRef.current?.(chatWindowId, selection, target) ?? null,
    [],
  );
  const stableGitChangeUnbind = useCallback(
    (
      chatWindowId: string,
      relationshipId: string,
      target?: ChatUnbindTarget,
    ): boolean | Promise<boolean> =>
      onGitChangeUnbindRef.current?.(chatWindowId, relationshipId, target) ?? true,
    [],
  );
  const stableWindowLimitReached = useCallback((limit: number): void => {
    onWindowLimitReachedRef.current?.(limit);
  }, []);
  const stableWindowTypeLimitReached = useCallback(
    (type: WindowType, limit: number, cfg?: AppWindow["cfg"]): void => {
      onWindowTypeLimitReachedRef.current?.(type, limit, cfg);
    },
    [],
  );
  const readParallelSessionLimit = useCallback((): number => parallelSessionLimitRef.current, []);
  // The persisted layout carries the parked Chats too, so they count toward its window cap.
  const hiddenRef = useRef(NO_HIDDEN_WINDOWS);
  // Parked and kept windows are stored too, so both take their place under the cap.
  const readWindowCapacity = useCallback(
    (): number =>
      Math.max(0, workspaceWindowCapacity(parkedRef.current) - hiddenRef.current.wins.length),
    [],
  );

  const zc = useRef<number>(3);
  const snapZone = useRef<SnapZone | null>(null);
  const suppressNextServerPersistRef = useRef(false);
  // Compare the applied storage value on receipt and the fitted layout at flush time.
  const lastAppliedSerializedRef = useRef<string | null>(null);
  const incomingLayoutRef = useRef<string | null>(null);
  const beforeApplyRemote = useCallback((): void => {
    suppressNextServerPersistRef.current = true;
  }, []);

  const selectionRef = useRef<WorkspaceUiSelectionState>(selection);
  selectionRef.current = selection;
  const workspaceClipboardRef = useRef<string | null>(null);
  const workspaceClipboardPasteCountRef = useRef(1);
  // Cut is a MOVE, and the clipboard descriptor is content-free by ADR-0123 D5 —
  // right for a duplicate, but restoring only geometry would silently destroy a
  // cut window's state (a Files root and active path, an Editor's file, a
  // Terminal's cwd, a Browser's URL). The windows this session just removed are
  // therefore held verbatim here until the next paste puts them back. This
  // buffer stays in memory for this workspace only: it is never serialized into
  // the clipboard payload, never written to localStorage, and never reaches the
  // OS clipboard, so D5's "no content leaves the workspace" property is intact.
  const workspaceCutBufferRef = useRef<readonly AppWindow[] | null>(null);
  // A cut settles asynchronously, so the user can copy (or cut again) before it
  // finishes. Each cut takes a generation; copy bumps it. Only the completion
  // whose generation is still current may write the move buffer or the paste
  // offset — otherwise a stale cut would resurrect its windows on the next
  // paste instead of duplicating what was copied last.
  const workspaceClipboardGenerationRef = useRef(0);
  const connsRef = useRef<Connection[]>([]);
  connsRef.current = conns;
  const winsById = useMemo<ReadonlyMap<string, AppWindow>>(
    () => new Map((wins ?? []).map((win) => [win.id, win])),
    [wins],
  );
  const connsById = useMemo<ReadonlyMap<string, Connection>>(
    () => new Map(conns.map((conn) => [conn.id, conn])),
    [conns],
  );
  const connsByEndpoint = useMemo<ReadonlyMap<string, readonly Connection[]>>(() => {
    const next = new Map<string, Connection[]>();
    for (const conn of conns) {
      const a = next.get(conn.a);
      if (a === undefined) next.set(conn.a, [conn]);
      else a.push(conn);
      const b = next.get(conn.b);
      if (b === undefined) next.set(conn.b, [conn]);
      else b.push(conn);
    }
    return next;
  }, [conns]);
  const winsByIdRef = useRef<ReadonlyMap<string, AppWindow>>(winsById);
  winsByIdRef.current = winsById;
  const connsByIdRef = useRef<ReadonlyMap<string, Connection>>(connsById);
  connsByIdRef.current = connsById;
  const connsByEndpointRef = useRef<ReadonlyMap<string, readonly Connection[]>>(connsByEndpoint);
  connsByEndpointRef.current = connsByEndpoint;
  // Close and cut tear down the closed window's relationships to parked Chats too.
  const teardownIndex = useMemo(
    () => workspaceTeardownIndex(winsById, connsByEndpoint, parked),
    [winsById, connsByEndpoint, parked],
  );
  const teardownIndexRef = useRef(teardownIndex);
  teardownIndexRef.current = teardownIndex;
  const pendingWindowClosesRef = useRef(new Set<string>());
  // In-flight connection teardowns, keyed by connection id. Batch dedupe only
  // covers one operation: while a cut waits for its unbinds, a close (or a
  // second cut) of the OTHER endpoint reads the same pre-close connection
  // snapshot and would start that edge's server-side unbind again. Overlapping
  // operations share this promise instead, so each connection is torn down
  // exactly once no matter how many closes reach it.
  const pendingConnectionTeardownsRef = useRef(new Map<string, Promise<boolean>>());
  // Refs for the click-to-connect flow. connectingRef is a synchronous view of
  // the `connecting` state for handlers fired from child components (confirm).
  // connectCleanupRef stores the global pointermove listener disposer so we
  // can tear it down from cancel/confirm without re-attaching effects.
  const connectingRef = useRef<ConnectingState | null>(null);
  connectingRef.current = connecting;
  const connectCleanupRef = useRef<(() => void) | null>(null);
  const cancelConnectRef = useRef<() => void>(() => undefined);
  // GEN-UI-KEYBOARD-009 — the keyboard snap chords drive the same setSnap/commitSnap
  // path as a pointer drag snap. The snap actions are assembled below (after this
  // ref is created); the ref is populated in the same render before any keydown.
  const snapChordRef = useRef<SnapChordActions | null>(null);

  const { viewRef, worldVP, zoomTo, fitView, resetView, panBy, placeView, rect } = usePanZoom({
    storageScope,
    layoutLocked,
    isLayoutLocked,
    wsRef,
    view,
    cameraSmoothness,
    winsRef,
    selectionRef,
    setView,
    setWins,
    cameraAnchorOf: camera.anchorOf,
  });
  const arranger = useWorkspaceArrangement({
    wsRef,
    viewRef,
    camera,
    placeView,
    windows: windowState,
    fitMaximized: fitMaximizedWindows,
  });
  const layoutTarget = useMemo<WorkspaceLayoutTarget>(
    () => ({ setStoredWins, readStoredWins, setConns, setParked, arranger, hiddenRef }),
    [arranger, readStoredWins, setStoredWins],
  );

  // What every save writes: the open layout plus its parked Chats (workspaceParking.ts). Always the
  // stored frames, never the shown ones, so a resize leaves the saved layout alone.
  const persistedLayout = useMemo(
    () => (storedWins === null ? null : mergeParkedWorkspace(storedWins, conns, parked)),
    [storedWins, conns, parked],
  );
  useHydrate({
    storageScope,
    layout: layoutTarget,
    wsRef,
    worldVP,
    zc,
    lastAppliedSerializedRef,
  });
  useWorkspaceStorageSync({
    storageScope,
    layout: layoutTarget,
    worldVP,
    zc,
    beforeApplyRemote,
    lastAppliedSerializedRef,
    incomingLayoutRef,
  });
  useWorkspaceServerSync({
    storageScope,
    layout: layoutTarget,
    worldVP,
    wins: persistedLayout?.wins ?? null,
    conns: persistedLayout?.conns ?? conns,
    zc,
    suppressNextPersistRef: suppressNextServerPersistRef,
  });

  useConnectionPrune(wins, setConns, setParked);
  // After the prune: a reopened Chat's connections are added once its window is back, so the
  // prune of this same render (which still sees it parked) must have run first.
  useParallelLimitParking({
    wins: storedWins,
    parked,
    parallelSessionLimit,
    connsRef,
    setWins: setStoredWins,
    setConns,
    setParked,
    zc,
    onTypeLimitRef: onWindowTypeLimitReachedRef,
  });

  useEffect(() => {
    if (wins === null) {
      setSelection((current) =>
        current.focusedWindowId === null && current.selectedWindowIds.length === 0
          ? current
          : { focusedWindowId: null, selectedWindowIds: [] },
      );
      return;
    }
    setSelection((current) => normalizeWorkspaceSelection(wins, current));
  }, [wins]);

  // Debounced localStorage persistence (issue #1580): a drag/resize mutates wins
  // every frame; without this each frame ran a synchronous sanitize + JSON.stringify
  // + setItem. Sanitize windows once and reuse the result for connection pruning/persistence.
  useDebouncedPersist(() => {
    if (persistedLayout === null) return;
    const layout = withHiddenWindows(persistedLayout, hiddenRef.current);
    const persisted = sanitizePersistedWorkspace(layout.wins, layout.conns);
    const serialized = JSON.stringify({ windows: persisted.wins, connections: persisted.conns });
    // Suppress only the actual incoming layout. A local edit can replace the pending
    // save before the trailing debounce runs, including on pagehide.
    const incoming = incomingLayoutRef.current;
    incomingLayoutRef.current = null;
    if (serialized === incoming) return;
    persistList(WS_LS, persisted.wins, storageScope);
    persistList(CONN_LS, persisted.conns, storageScope);
    // Track what is now durably applied so a cross-tab storage event echoing this
    // exact value is recognised as a no-op (PERSISTENCE-001 equality guard).
    lastAppliedSerializedRef.current = serialized;
  }, [persistedLayout, storageScope]);

  useKeyboardCtrls({ setWins, rect, cancelConnectRef, snapRef: snapChordRef, isLayoutLocked });

  // Issue #1580 — the WorkspaceApi object and all of its action closures are the
  // props that flow into every WindowFrame and the ConnectionsLayer. Built fresh
  // each render they change identity every pan/zoom rAF frame, which makes any
  // React.memo on those children a permanent no-op and re-renders all N windows
  // per frame. Every closure below already mutates via setWins functional updaters
  // and reads live state through winsRef/connsRef/viewRef/zc, so it captures NO
  // stale wins/conns/view and can be built ONCE. The optional scope-bind callbacks are
  // now routed through refs (stable* wrappers, GEN-PERF-RENDER-001), so even a parent
  // swapping their identities every render no longer rebinds connectActions/api.
  const mutations = useMemo(
    () =>
      makeMutations({
        onWindowLimitReached: stableWindowLimitReached,
        onWindowTypeLimitReached: stableWindowTypeLimitReached,
        parallelSessionLimit: readParallelSessionLimit,
        windowCapacity: readWindowCapacity,
        setWins,
        zc,
        worldVP,
        winsRef,
      }),
    [
      setWins,
      stableWindowLimitReached,
      stableWindowTypeLimitReached,
      readParallelSessionLimit,
      readWindowCapacity,
      worldVP,
      winsRef,
    ],
  );
  const focusWindow = useCallback<WorkspaceApi["focus"]>(
    (id) => {
      const target = winsByIdRef.current.get(id);
      if (target !== undefined && isWorkspaceWindowSelectable(target)) {
        setSelection((current) =>
          normalizeWorkspaceSelection(winsRef.current, {
            ...current,
            focusedWindowId: id,
          }),
        );
      }
      mutations.focus(id);
    },
    [mutations, winsByIdRef, winsRef],
  );
  const activateWindow = useCallback<WorkspaceApi["activateWindow"]>(
    (id) => {
      const target = winsByIdRef.current.get(id);
      if (target !== undefined && isWorkspaceWindowSelectable(target)) {
        const replacesSelection = !selectionRef.current.selectedWindowIds.includes(id);
        setSelection((current) =>
          replacesSelection
            ? replaceWorkspaceSelection(winsRef.current, [id])
            : normalizeWorkspaceSelection(winsRef.current, {
                ...current,
                focusedWindowId: id,
              }),
        );
      }
      mutations.focus(id);
    },
    [mutations, selectionRef, winsByIdRef, winsRef],
  );
  const currentWindowStack = useCallback(
    (): readonly string[] =>
      [...winsRef.current].sort((left, right) => right.z - left.z).map((window) => window.id),
    [winsRef],
  );
  const layout = useMemo(() => makeLayoutActions({ setWins, worldVP }), [setWins, worldVP]);
  const activateLayoutOwner = useCallback(
    (ownerId: string | null): void => {
      if (ownerId === null || worldVP() === null) return;
      setSelection({
        focusedWindowId: ownerId,
        selectedWindowIds: isLayoutLocked() ? [] : [ownerId],
      });
      mutations.focus(ownerId);
    },
    [isLayoutLocked, mutations, setSelection, worldVP],
  );
  const addWithActivation = useCallback<WorkspaceApi["add"]>(
    (type, cfg) => {
      if (worldVP() === null) return null;
      const predictedId = predictableAddWindowId(winsRef.current, type, cfg, {
        parallelSessionLimit: readParallelSessionLimit(),
        windowCapacity: readWindowCapacity(),
      });
      const createdId = mutations.add(type, cfg);
      const activatedId = createdId ?? predictedId;
      activateLayoutOwner(activatedId);
      return activatedId;
    },
    [
      activateLayoutOwner,
      mutations,
      readParallelSessionLimit,
      readWindowCapacity,
      winsRef,
      worldVP,
    ],
  );
  const toggleToolWithActivation = useCallback<WorkspaceApi["toggleTool"]>(
    (type) => {
      const ownerId = toolToggleActivationWindowId(winsRef.current, type, readWindowCapacity());
      const outcome = mutations.toggleTool(type);
      activateLayoutOwner(ownerId);
      return outcome;
    },
    [activateLayoutOwner, mutations, readWindowCapacity, winsRef],
  );
  const setToolOpenWithActivation = useCallback<WorkspaceApi["setToolOpen"]>(
    (type, open) => {
      const ownerId = open
        ? toolToggleActivationWindowId(winsRef.current, type, readWindowCapacity())
        : null;
      mutations.setToolOpen(type, open);
      activateLayoutOwner(ownerId);
    },
    [activateLayoutOwner, mutations, readWindowCapacity, winsRef],
  );
  const tileAllWithActivation = useCallback<WorkspaceApi["tileAll"]>(() => {
    const ownerId = frontmostLayoutWindowId(winsRef.current, { includeMinimized: true });
    layout.tileAll();
    activateLayoutOwner(ownerId);
  }, [activateLayoutOwner, layout, winsRef]);
  const splitFrontWithActivation = useCallback<WorkspaceApi["splitFront"]>(() => {
    const ownerId = frontmostLayoutWindowId(winsRef.current, { includeMinimized: false });
    layout.splitFront();
    activateLayoutOwner(ownerId);
  }, [activateLayoutOwner, layout, winsRef]);
  const cascadeWithActivation = useCallback<WorkspaceApi["cascade"]>(() => {
    const ownerId = frontmostLayoutWindowId(winsRef.current, { includeMinimized: true });
    layout.cascade();
    activateLayoutOwner(ownerId);
  }, [activateLayoutOwner, layout, winsRef]);
  const snap = useMemo(
    () => makeSnapActions({ setSnapPrev, snapZone, worldVP, update: mutations.update }),
    [setSnapPrev, snapZone, worldVP, mutations],
  );
  // GEN-UI-KEYBOARD-009 — publish the snap actions to the keyboard-chord ref so
  // Cmd/Ctrl+Alt+Arrow can arm and commit a snap without re-attaching the keydown
  // listener when the (memoized) snap actions change identity.
  snapChordRef.current = snap;
  const makeWorkspaceConnectActions = useCallback(
    (focus: ConnectArgs["focus"]) =>
      makeConnectActions({
        wsRef,
        viewRef,
        winsRef,
        connsRef,
        winsByIdRef,
        connsByIdRef,
        connsByEndpointRef,
        connectingRef,
        connectCleanupRef,
        focus,
        setConns,
        setConnecting,
        onConnectionOutcome: setConnectionOutcome,
        onScopeBind: stableScopeBind,
        onScopeUnbind: stableScopeUnbind,
        onConnectorBind: stableConnectorBind,
        onConnectorUnbind: stableConnectorUnbind,
        onGitChangeBind: stableGitChangeBind,
        onGitChangeUnbind: stableGitChangeUnbind,
        onConnectionUnbindFailure: reportConnectionUnbindFailure,
      }),
    [
      wsRef,
      viewRef,
      winsRef,
      connsRef,
      winsByIdRef,
      connsByIdRef,
      connsByEndpointRef,
      connectingRef,
      connectCleanupRef,
      setConns,
      setConnecting,
      stableScopeBind,
      stableScopeUnbind,
      stableConnectorBind,
      stableConnectorUnbind,
      stableGitChangeBind,
      stableGitChangeUnbind,
    ],
  );
  const connectActions = useMemo(
    () => makeWorkspaceConnectActions(focusWindow),
    [makeWorkspaceConnectActions, focusWindow],
  );
  const connect = useCallback<WorkspaceApi["connect"]>(
    (a, b, shouldFocus) => {
      if (shouldFocus === undefined) {
        connectActions.connect(a, b);
        return;
      }
      makeWorkspaceConnectActions((id) => {
        if (shouldFocus()) focusWindow(id);
      }).connect(a, b);
    },
    [connectActions, makeWorkspaceConnectActions, focusWindow],
  );
  cancelConnectRef.current = connectActions.cancelConnect;

  const teardownClosedConnection = useCallback(
    (ownerId: string, conn: Connection): Promise<boolean> =>
      teardownConnectionOnce(pendingConnectionTeardownsRef.current, conn, () => {
        const owner = winsByIdRef.current.get(ownerId);
        if (owner === undefined) return Promise.resolve(true);
        return unbindClosedWindowConnection(
          ownerId,
          owner,
          conn,
          teardownIndexRef.current.winsById,
          stableScopeUnbind,
          stableConnectorUnbind,
          stableGitChangeUnbind,
        );
      }),
    [
      stableConnectorUnbind,
      stableGitChangeUnbind,
      stableScopeUnbind,
      teardownIndexRef,
      winsByIdRef,
    ],
  );

  // uiux-fix F008 C120 — closing a connected window must fire the same unbind callbacks as
  // removing the edge badge (removeConn), otherwise the visible relationship disappears while
  // the chat stays server-side grounded against the folder/capsule. useConnectionPrune cannot
  // do this: by the time it runs, the closed window is gone from winsRef and the bind roots can
  // no longer be derived — so the teardown runs here, BEFORE the window list shrinks. The prune
  // effect afterwards only sweeps the now-orphaned edge objects.
  // Resolves to the ids that actually left the workspace. Batch-aware on
  // purpose: when BOTH endpoints of one connection are closed together (a cut
  // whose selection contains both), every caller works from the same pre-close
  // connection snapshot, so a per-window loop would issue that edge's
  // server-side unbind TWICE. A non-idempotent second unbind can fail and leave
  // the batch half-applied, so each connection is torn down exactly once here,
  // keyed by connection id, and a refused edge blocks only the endpoints that
  // belong to it.
  const isLiveWindowCloseReady = useCallback(
    (target: AppWindow): boolean =>
      isWorkspaceWindowCloseReady(
        winsRef.current.find(({ id }) => id === target.id),
        target,
      ),
    [winsRef],
  );
  const finishWindowCloses = useCallback(
    async (prepared: readonly AppWindow[]): Promise<readonly string[]> => {
      const ready = prepared.filter(isLiveWindowCloseReady);
      if (ready.length === 0) return [];
      const targets = ready.map(({ id }) => id);
      const byConnection = batchConnectionTeardowns(
        targets,
        teardownIndexRef.current.connsByEndpoint,
      );
      // Unconnected windows keep the synchronous close they have always had.
      if (byConnection.length === 0) {
        for (const id of targets) mutations.close(id);
        return targets;
      }
      for (const id of targets) pendingWindowClosesRef.current.add(id);
      try {
        const outcomes = await Promise.all(
          byConnection.map(async ({ conn, ownerId }) => ({
            conn,
            accepted: await teardownClosedConnection(ownerId, conn),
          })),
        );
        const refused = refusedTeardownEndpoints(outcomes, new Set(targets));
        // Edits may arrive while unbind waits. Preserve those windows, and reflect every
        // acknowledged unbind even when a new draft now prevents its window from closing.
        const removed = new Set(
          outcomes.filter((item) => item.accepted).map((item) => item.conn.id),
        );
        setConns((current) => current.filter((conn) => !removed.has(conn.id)));
        setParked((current) => withoutParkedConnections(current, removed));
        const closed = ready
          .filter((target) => !refused.has(target.id) && isLiveWindowCloseReady(target))
          .map(({ id }) => id);
        for (const id of closed) mutations.close(id);
        return closed;
      } finally {
        for (const id of targets) pendingWindowClosesRef.current.delete(id);
      }
    },
    [
      isLiveWindowCloseReady,
      teardownIndexRef,
      teardownClosedConnection,
      mutations,
      setConns,
      setParked,
    ],
  );

  const closeWindowsWithTeardown = useCallback(
    async (ids: readonly string[]): Promise<readonly string[]> => {
      const current = new Map(winsRef.current.map((window) => [window.id, window]));
      const targets = ids
        .map((id) => current.get(id))
        .filter(
          (window): window is AppWindow =>
            window !== undefined && !pendingWindowClosesRef.current.has(window.id),
        );
      const requiresPreparation = (window: AppWindow): boolean =>
        closePreparationFor(window)?.prepare !== undefined ||
        (window.type === "coding" && workbenchHandoffReference(window.cfg) !== undefined) ||
        windowCloseReviewKey(window) !== undefined;
      if (!targets.some(requiresPreparation)) return finishWindowCloses(targets);
      for (const { id } of targets) pendingWindowClosesRef.current.add(id);
      try {
        const accepted = await Promise.all(
          targets.map((window) => prepareWindowClose(window, () => isLiveWindowCloseReady(window))),
        );
        return await finishWindowCloses(targets.filter((_window, index) => accepted[index]));
      } finally {
        for (const { id } of targets) pendingWindowClosesRef.current.delete(id);
      }
    },
    [finishWindowCloses, isLiveWindowCloseReady, winsRef],
  );

  const panelClosedRef = useRef(opts.onPanelClosed);
  useLayoutEffect(() => {
    panelClosedRef.current = opts.onPanelClosed;
  }, [opts.onPanelClosed]);
  const closeWithTeardown = useCallback<WorkspaceApi["close"]>(
    (id) => {
      const panel = winsRef.current.find((win) => win.id === id);
      void closeWindowsWithTeardown([id]).then((closed) => {
        if (panel === undefined || !closed.includes(id)) return;
        const kind = WIN_TYPES[panel.type];
        // A limited type (Chat, Workbench) keeps its own session lifecycle: Undo could only open a blank one.
        const isPanel =
          kind.tool === true && kind.singleton === true && kind.parallelLimited !== true;
        if (isPanel && !panel.minimized)
          panelClosedRef.current?.(panel);
      });
    },
    [closeWindowsWithTeardown, winsRef],
  );

  const closeActions = useMemo<Pick<WorkspaceApi, "close" | "closeSettled">>(
    () => ({
      close: closeWithTeardown,
      closeSettled: async (id): Promise<boolean> =>
        (await closeWindowsWithTeardown([id])).includes(id),
    }),
    [closeWithTeardown, closeWindowsWithTeardown],
  );

  const updateConnBoundScope = useCallback<WorkspaceApi["updateConnBoundScope"]>(
    (connId, scope, requestedScope) => {
      const connection = connsRef.current.find((conn) => conn.id === connId);
      if (connection === undefined) return;
      if (requestedScope !== undefined) {
        setWins(
          (ws) =>
            ws?.map((window) => canonicalFilesWindow(window, connection, scope, requestedScope)) ??
            null,
        );
      }
      setConns((cs) =>
        cs.map((conn) => (conn.id === connId ? acknowledgedConnection(conn, scope) : conn)),
      );
    },
    [connsRef, setConns, setWins],
  );

  const updateConnGitChangeScope = useCallback<
    NonNullable<WorkspaceApi["updateConnGitChangeScope"]>
  >(
    (connId, scope) => {
      setConns((cs) =>
        cs.map((conn) =>
          conn.id === connId
            ? { ...conn, boundGitChangeRelationshipId: scope.relationshipId }
            : conn,
        ),
      );
    },
    [setConns],
  );

  // Issue #1580 — stable accessor for the live view (mirrors rect()); lets window
  // children read pan/zoom at gesture-start without a per-frame `view` prop.
  const currentView = useCallback((): View => viewRef.current, [viewRef]);
  const currentSelection = useCallback<WorkspaceApi["currentSelection"]>(
    () => selectionRef.current,
    [selectionRef],
  );
  const replaceSelection = useCallback<WorkspaceApi["replaceSelection"]>(
    (windowIds) => {
      setSelection((current) => {
        const next = replaceWorkspaceSelection(winsRef.current, windowIds);
        return next.focusedWindowId === current.focusedWindowId &&
          next.selectedWindowIds.length === current.selectedWindowIds.length &&
          next.selectedWindowIds.every((id, index) => id === current.selectedWindowIds[index])
          ? current
          : next;
      });
    },
    [winsRef],
  );
  const toggleWindowSelection = useCallback<WorkspaceApi["toggleWindowSelection"]>(
    (windowId) => {
      setSelection((current) => toggleWorkspaceSelection(winsRef.current, current, windowId));
    },
    [winsRef],
  );
  const clearSelection = useCallback<WorkspaceApi["clearSelection"]>(() => {
    setSelection((current) =>
      current.focusedWindowId === null && current.selectedWindowIds.length === 0
        ? current
        : { focusedWindowId: null, selectedWindowIds: [] },
    );
  }, []);
  const moveSelectedWindowsBy = useCallback<WorkspaceApi["moveSelectedWindowsBy"]>(
    (dx, dy) => {
      const vp = worldVP();
      if (vp === null) return { dx: 0, dy: 0 };
      const result = moveSelectedWorkspaceWindows(
        winsRef.current,
        selectionRef.current.selectedWindowIds,
        { dx, dy },
        vp,
      );
      if (result.wins !== winsRef.current) {
        winsRef.current = result.wins as AppWindow[];
        setWins(result.wins as AppWindow[]);
      }
      return result.appliedDelta;
    },
    [selectionRef, setWins, winsRef, worldVP],
  );
  const copySelectedWindows = useCallback<WorkspaceApi["copySelectedWindows"]>(() => {
    if (!winsReadyRef.current) return { captured: 0, skipped: 0, overflow: 0 };
    const built = buildWorkspaceClipboardPayload(
      winsRef.current,
      selectionRef.current.selectedWindowIds,
    );
    if (built.payload === null) {
      return { captured: 0, skipped: built.skippedCount, overflow: built.overflowCount };
    }
    workspaceClipboardRef.current = built.payload;
    workspaceClipboardPasteCountRef.current = 1;
    // A copy supersedes a pending move: the next paste must duplicate what was
    // just copied, not restore windows an earlier cut removed. Bumping the
    // generation also disarms a cut that has not settled yet.
    workspaceCutBufferRef.current = null;
    workspaceClipboardGenerationRef.current += 1;
    return {
      captured: built.capturedWindowIds.length,
      skipped: built.skippedCount,
      overflow: built.overflowCount,
    };
  }, [selectionRef, winsReadyRef, winsRef]);
  // Issue #2150 follow-up — cut captures the same content-free descriptors copy
  // does, then closes exactly the captured windows. Only duplicable windows are
  // ever closed, so the first paste can always restore what a cut removed.
  // Removal goes through closeWithTeardown, not a raw setWins filter: a cut
  // window can be a connected chat/files/connector endpoint, and only
  // closeWithTeardown fires the scope/connector unbind callbacks that keep the
  // chat's server-side grounding in sync with the visible connection (see the
  // uiux-fix F008 C120 comment on closeWithTeardown below) — a bare filter would
  // silently orphan that server-side binding while the edge and window vanish.
  const cutSelectedWindows = useCallback<WorkspaceApi["cutSelectedWindows"]>(() => {
    const empty = (capture: WorkspaceClipboardCaptureResult): WorkspaceClipboardCutResult => ({
      ...capture,
      settled: Promise.resolve(capture),
    });
    if (!winsReadyRef.current) return empty({ captured: 0, skipped: 0, overflow: 0 });
    const built = buildWorkspaceClipboardPayload(
      winsRef.current,
      selectionRef.current.selectedWindowIds,
    );
    if (built.payload === null) {
      return empty({ captured: 0, skipped: built.skippedCount, overflow: built.overflowCount });
    }
    workspaceClipboardRef.current = built.payload;
    // Cut/paste is a move, so the FIRST paste restores at the original geometry
    // (offset 0) from the buffer below. Anything the teardown refuses stays
    // open, so it is neither buffered nor reported, and the offset falls back to
    // the ordinary duplicate spacing.
    workspaceClipboardPasteCountRef.current = 0;
    workspaceCutBufferRef.current = null;
    workspaceClipboardGenerationRef.current += 1;
    const generation = workspaceClipboardGenerationRef.current;
    const snapshot = new Map(winsRef.current.map((win) => [win.id, win]));
    const settled = closeWindowsWithTeardown(built.capturedWindowIds).then(
      (closed): WorkspaceClipboardCaptureResult => {
        const moved = closed
          .map((id) => snapshot.get(id))
          .filter((win): win is AppWindow => win !== undefined);
        // A copy or a newer cut that landed while this teardown was in flight
        // owns the clipboard now; this completion only reports what it closed.
        if (workspaceClipboardGenerationRef.current === generation) {
          workspaceCutBufferRef.current = moved.length > 0 ? moved : null;
          if (closed.length !== built.capturedWindowIds.length) {
            workspaceClipboardPasteCountRef.current = 1;
          }
        }
        return {
          captured: closed.length,
          skipped: built.skippedCount,
          overflow: built.overflowCount,
        };
      },
    );
    return {
      captured: built.capturedWindowIds.length,
      skipped: built.skippedCount,
      overflow: built.overflowCount,
      settled,
    };
  }, [closeWindowsWithTeardown, selectionRef, winsReadyRef, winsRef]);
  // Completes a pending move: puts the windows a cut removed back exactly as
  // they were — same ids where still free, same cfg, same geometry — instead of
  // pasting the content-free duplicate descriptor. Returns null when no move is
  // pending, so paste falls through to the ordinary duplicate path.
  const restoreCutWindows = useCallback((): WorkspaceClipboardPasteResult | null => {
    const buffered = workspaceCutBufferRef.current;
    if (buffered === null) return null;
    const taken = new Set(winsRef.current.map((win) => win.id));
    const pending = buffered.filter((win) => !taken.has(win.id));
    // A restore opens windows like any other paste: Chats and Workbenches only up to the
    // parallel-session limit, then the workspace-wide capacity.
    const admission = admitWorkspaceWindows(
      winsRef.current,
      pending,
      readParallelSessionLimit(),
      readWindowCapacity(),
    );
    const restorable = admission.admitted;
    const limitReached = restorable.length < pending.length;
    if (admission.typeLimitReached !== undefined) {
      onWindowTypeLimitReachedRef.current?.(admission.typeLimitReached, readParallelSessionLimit());
    } else if (limitReached) stableWindowLimitReached(readWindowCapacity());
    // The buffer is the ONLY copy of each cut window's state, so what the limits
    // could not take stays buffered for a later paste rather than being dropped.
    const admitted = new Set<AppWindow>(restorable);
    const remaining = pending.filter((win) => !admitted.has(win));
    workspaceCutBufferRef.current = remaining.length > 0 ? remaining : null;
    if (restorable.length === 0) return { pasted: 0, limitReached };
    let z = zc.current;
    const restored = restorable.map((win) => ({ ...win, z: ++z }));
    zc.current = z;
    const next = [...winsRef.current, ...restored];
    // Once the whole move has landed, the next paste of the same clipboard is a
    // duplicate again, so it offsets.
    if (remaining.length === 0) workspaceClipboardPasteCountRef.current = 1;
    setWins(next);
    setSelection(
      replaceWorkspaceSelection(
        next,
        restored.map((win) => win.id),
      ),
    );
    return { pasted: restored.length, limitReached };
  }, [
    readParallelSessionLimit,
    readWindowCapacity,
    setWins,
    stableWindowLimitReached,
    winsRef,
    zc,
  ]);

  const pasteCopiedWindows = useCallback<WorkspaceApi["pasteCopiedWindows"]>(() => {
    const none = { pasted: 0, limitReached: false } as const;
    if (!winsReadyRef.current) return none;
    const restored = restoreCutWindows();
    if (restored !== null) return restored;
    if (workspaceClipboardRef.current === null) return none;
    const vp = worldVP();
    if (vp === null) return none;
    const result = duplicateWorkspaceClipboardWindows({
      wins: winsRef.current,
      payload: workspaceClipboardRef.current,
      viewport: vp,
      zStart: zc.current,
      nowMs: Date.now(),
      pasteOffsetPx: WORKSPACE_CLIPBOARD_PASTE_OFFSET_PX * workspaceClipboardPasteCountRef.current,
      parallelSessionLimit: readParallelSessionLimit(),
      windowCapacity: readWindowCapacity(),
    });
    if (result === null) return none;
    if (result.typeLimitReached !== undefined) {
      onWindowTypeLimitReachedRef.current?.(result.typeLimitReached, readParallelSessionLimit());
    } else if (result.limitReached) stableWindowLimitReached(readWindowCapacity());
    if (result.pastedWindowIds.length === 0)
      return { pasted: 0, limitReached: result.limitReached };
    zc.current = result.nextZ;
    workspaceClipboardPasteCountRef.current += 1;
    setWins(result.wins as AppWindow[]);
    setSelection(replaceWorkspaceSelection(result.wins, result.pastedWindowIds));
    return { pasted: result.pastedWindowIds.length, limitReached: result.limitReached };
  }, [
    readParallelSessionLimit,
    readWindowCapacity,
    restoreCutWindows,
    setWins,
    stableWindowLimitReached,
    winsReadyRef,
    winsRef,
    worldVP,
    zc,
  ]);

  // Component unmount must also drop the global listener.
  useEffect(
    () => () => {
      if (connectCleanupRef.current !== null) {
        connectCleanupRef.current();
        connectCleanupRef.current = null;
      }
    },
    [],
  );

  // Issue #1580 — assemble the api once per stable-input change. Because every
  // member above is now referentially stable across pan/zoom/drag frames, this
  // object keeps a constant identity during gestures, which is what lets the
  // React.memo on WindowFrame/ConnectionsLayer collapse the per-frame re-render
  // storm from O(N windows) to O(windows that actually changed).
  const rawApi = useMemo<WorkspaceApi>(
    () => ({
      toggleLayoutLock,
      add: addWithActivation,
      openEditorFile: mutations.openEditorFile,
      toggleTool: toggleToolWithActivation,
      setToolOpen: setToolOpenWithActivation,
      activateWindow,
      focus: focusWindow,
      currentWindowStack,
      currentSelection,
      replaceSelection,
      toggleWindowSelection,
      clearSelection,
      moveSelectedWindowsBy,
      copySelectedWindows,
      cutSelectedWindows,
      pasteCopiedWindows,
      ...closeActions,
      minimize: mutations.minimize,
      restore: mutations.restore,
      maximize: mutations.maximize,
      update: mutations.update,
      setSnap: snap.setSnap,
      commitSnap: snap.commitSnap,
      tileAll: tileAllWithActivation,
      splitFront: splitFrontWithActivation,
      cascade: cascadeWithActivation,
      startConnect: connectActions.startConnect,
      confirmConnect: connectActions.confirmConnect,
      cancelConnect: connectActions.cancelConnect,
      removeConn: connectActions.removeConn,
      updateConnBoundScope,
      updateConnGitChangeScope,
      connect,
      linkedFilesRoot: connectActions.linkedFilesRoot,
      linkedFilesContext: connectActions.linkedFilesContext,
      linkedAllFilesRoots: connectActions.linkedAllFilesRoots,
      linkedConnectorCapsuleIds: connectActions.linkedConnectorCapsuleIds,
      linkedConnectorCapsuleSetIds: connectActions.linkedConnectorCapsuleSetIds,
      linkedFigmaSnapshotRunIds: connectActions.linkedFigmaSnapshotRunIds,
      linkedFigmaSnapshotSources: connectActions.linkedFigmaSnapshotSources,
      linkedImageSources: connectActions.linkedImageSources,
      linkedGitChangeComparisons: connectActions.linkedGitChangeComparisons,
      zoomTo,
      fitView,
      resetView,
      panBy,
      rect,
      currentView,
    }),
    [
      toggleLayoutLock,
      mutations,
      snap,
      addWithActivation,
      toggleToolWithActivation,
      setToolOpenWithActivation,
      tileAllWithActivation,
      splitFrontWithActivation,
      cascadeWithActivation,
      connectActions,
      connect,
      closeActions,
      activateWindow,
      focusWindow,
      currentWindowStack,
      currentSelection,
      replaceSelection,
      toggleWindowSelection,
      clearSelection,
      moveSelectedWindowsBy,
      copySelectedWindows,
      cutSelectedWindows,
      pasteCopiedWindows,
      updateConnBoundScope,
      updateConnGitChangeScope,
      currentView,
      zoomTo,
      fitView,
      resetView,
      panBy,
      rect,
    ],
  );

  const api = useMemo(
    () => protectWorkspaceLayout({ ...rawApi, updateCfgIf: mutations.updateCfgIf }, isLayoutLocked),
    [rawApi, isLayoutLocked, mutations.updateCfgIf],
  );

  return {
    layoutLocked,
    connectionOutcome,
    wins,
    winsById,
    snapPrev,
    palOpen,
    setPalOpen,
    conns,
    connecting,
    selection,
    view,
    api,
  };
}

function supportsCameraAnimation(smoothness: number): boolean {
  return (
    smoothness > 0 &&
    !prefersReducedCameraMotion() &&
    typeof window.requestAnimationFrame === "function" &&
    typeof window.cancelAnimationFrame === "function"
  );
}
