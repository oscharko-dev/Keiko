"use client";

// Register every body before the first frame renders, including windows restored at startup.
import "../widgets";

import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import type {
  QualityIntelligenceFigmaSnapshotSource,
  QualityIntelligenceImageSource,
  WorkspaceBinding,
  WorkspaceInstance,
} from "@oscharko-dev/keiko-contracts";
import type { ClientStageId } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { useTranslate, type I18nTranslate } from "@/lib/i18n";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import controlStyles from "../WorkspaceControls.module.css";
import { Icons } from "../Icons";
import { Button } from "../widgets/shared/Button";
import { useOptionalActiveWorkspace } from "../context/ActiveWorkspaceContext";
import { useOptionalChatSessionProject } from "../context/ChatSessionContext";
import {
  acquireGrabbingBodyStyle,
  isInteractiveControlTarget,
  isPrimaryActivationPointer,
  isTextEntryTarget,
  isWindowDragPointer,
} from "../interactionGuards";
import {
  hasConnectablePeer,
  receivesFilesContext,
  receivesFocusedFileContext,
  subText,
} from "./connectionUtils";
import {
  CHAT_MINI_W,
  localizedWindowInstanceTitle,
  localizedWindowTitle,
  WINDOW_FRAME_BORDER_PX,
  WIN_TYPES,
  type WindowCfgByType,
  type WindowRenderContext,
  type WindowType,
} from "./WindowsRegistry";
import { WindowBodyBoundary } from "./WindowBodyBoundary";
import { startingProjectRoot } from "./startingProjectRoot";
import { useHeaderFocusContinuity } from "./useHeaderFocusContinuity";
import type { AppWindow, ConnState, View } from "./types";
import type { WorkspaceApi, WorkspaceLinkedGitChangeComparison } from "../hooks/useWorkspace.types";
import { MIN_WORKSPACE_ZOOM } from "../hooks/workspaceArrangement";
import selectionStyles from "../WorkspaceSelection.module.css";
import { clampWorkspaceWindowOrigin } from "../windowRecovery";
import { WindowContentZoomProvider } from "./windowContentZoom";

// PascalCase aliases so the JSX tag itself signals "component", not member access (S6770).
const ZoomOutIcon = Icons.zoomOut;
const ZoomInIcon = Icons.zoomIn;
const MinimizeIcon = Icons.minimize;
const RestoreIcon = Icons.restore;
const MaximizeIcon = Icons.maximize;
const CloseIcon = Icons.close;

type CurrentRef<T> = { current: T };

const HANDLES = ["n", "s", "e", "w", "ne", "nw", "se", "sw"] as const;
type Handle = (typeof HANDLES)[number];

const PORTS = ["t", "r", "b", "l"] as const;
type Port = (typeof PORTS)[number];

const SNAP = 30;

const MIN_W_FALLBACK = 240;
const MIN_H_FALLBACK = 150;
const CONTENT_MIN_ZOOM = 0.5;
const CONTENT_MAX_ZOOM = 2;
const HEADER_CONTROL_GUTTER_PX = 210;
const HEADER_ZOOM_MIN_WIDTH_PX = 340;
// The tightest zoomed header keeps the reset and the Close button: 17px padding + 36 + 2 × 6 + 32 =
// 97 layout px.
const HEADER_ZOOM_RESET_MIN_LAYOUT_PX = 100;
const AUTO_GROW_EPSILON_PX = 8;

// The traffic-light cluster is a native <fieldset> (implicit role="group") rather than a div with
// role="group" (S6819). `.win-traffic` already sets display/gap/padding, but not the UA fieldset
// border, margin-inline and min-inline-size — those are neutralised here rather than in
// globals.css, which is behind a byte-exact visual-proof gate (#1300).
const WINDOW_TRAFFIC_GROUP_STYLE: CSSProperties = {
  border: 0,
  margin: 0,
  minInlineSize: 0,
};

interface WindowFrameProps {
  readonly layoutLocked?: boolean;
  readonly win: AppWindow & { readonly compactFrame?: boolean };
  readonly top: boolean;
  readonly connState: ConnState;
  readonly api: WorkspaceApi;
  readonly wsRef: RefObject<HTMLElement | null>;
  readonly selected?: boolean;
  readonly selectedWindowCount?: number;
  /**
   * Bumped by the parent whenever the cross-window link context changes (a
   * connection added/removed or any window's cfg/type mutated) but NOT on pure
   * geometry/z changes. Carried as a prop purely so React.memo re-renders this
   * window when context it derives from OTHER windows changes — without it the
   * memo would serve stale linked* context (issue #1580).
   */
  readonly linkRevision: number;
}

interface TooSmallProps {
  readonly win: AppWindow;
  readonly t: I18nTranslate;
  readonly layoutLocked: boolean;
  readonly api: Pick<
    WorkspaceApi,
    "maximize" | "update" | "toggleLayoutLock" | "currentView" | "zoomTo"
  >;
}

function fitTinyContent(win: AppWindow, clip: HTMLElement | null): number {
  const size = WIN_TYPES[win.type].tiny;
  // The window's own size selects the recovery and can be fractional, while client sizes are rounded.
  // The client size only caps it, for a frame the viewport cuts short.
  const own = { w: win.w - WINDOW_FRAME_BORDER_PX, h: win.h - WINDOW_FRAME_BORDER_PX };
  const width = Math.min(clip?.clientWidth || own.w, own.w);
  const height = Math.min(clip?.clientHeight || own.h, own.h);
  const fits = Math.min(width / size.w, height / size.h);
  return clampContentZoom(Math.floor(fits * 10) / 10);
}

function fitMaximizedTinyWindow(win: AppWindow, workspaceZoom: number): number {
  const { w, h } = WIN_TYPES[win.type].tiny;
  const ratio = Math.min(
    win.w / (w * CONTENT_MIN_ZOOM + WINDOW_FRAME_BORDER_PX),
    win.h / (h * CONTENT_MIN_ZOOM + WINDOW_FRAME_BORDER_PX),
  );
  return Math.max(MIN_WORKSPACE_ZOOM, Math.floor(workspaceZoom * ratio * 100) / 100);
}

interface TooSmallRecovery {
  readonly body: string;
  readonly action?: {
    readonly label: string;
    readonly stage: ClientStageId;
    readonly run: (clip: HTMLElement | null) => void;
  };
}

function smallWindowRecovery({ win, t, layoutLocked, api }: TooSmallProps): TooSmallRecovery {
  if ((win.zoom ?? 1) > CONTENT_MIN_ZOOM) {
    return {
      body: t("window.tooSmall.body"),
      action: {
        label: t("window.tooSmall.fit"),
        stage: "window recovery fit",
        run: (clip) => api.update(win.id, { zoom: fitTinyContent(win, clip) }),
      },
    };
  }
  if (layoutLocked) {
    return {
      body: t("window.tooSmall.unlock"),
      action: {
        label: t("header.unlockLayout"),
        stage: "window recovery unlock",
        run: api.toggleLayoutLock,
      },
    };
  }
  if (!win.max) {
    return {
      body: t("window.tooSmall.fullscreen"),
      action: {
        label: t("window.tip.fullscreen"),
        stage: "window recovery full screen",
        run: () => api.maximize(win.id),
      },
    };
  }
  const workspaceZoom = api.currentView().zoom;
  if (workspaceZoom > MIN_WORKSPACE_ZOOM) {
    return {
      body: t("window.tooSmall.workspaceZoom"),
      action: {
        label: t("window.tooSmall.zoomWorkspace"),
        stage: "window recovery workspace zoom",
        run: () => api.zoomTo(fitMaximizedTinyWindow(win, api.currentView().zoom)),
      },
    };
  }
  return { body: t("window.tooSmall.browserZoom") };
}

// A person's recovery click is routine evidence of its own closed stage, never a failure report.
function reportWindowRecovery(stage: ClientStageId): void {
  reportClientDiagnostic("[keiko] small window recovery", {
    correlationId: newClientCorrelationId(),
    stageReport: { stage, phase: "settled", ordinal: 1, durationMs: 0 },
  });
}

function TooSmall(props: TooSmallProps): ReactNode {
  const { win, t } = props;
  const Icon = Icons[WIN_TYPES[win.type].icon];
  const { body, action } = smallWindowRecovery(props);
  const recover = (event: ReactMouseEvent<HTMLButtonElement>): void => {
    const clip = event.currentTarget.closest<HTMLElement>(".win-frame-clip");
    clip?.closest<HTMLElement>(".window")?.focus({ preventScroll: true });
    if (action === undefined) return;
    reportWindowRecovery(action.stage);
    action.run(clip);
  };
  return (
    <div className={`too-small ${controlStyles.cmpTooSmall}`}>
      <div className="ts-ico">
        <Icon size={28} />
      </div>
      <div className="ts-title">
        {t("window.tooSmall.title", { label: localizedWindowTitle(t, win.type) })}
      </div>
      <div className="ts-sub">{body}</div>
      {action === undefined ? null : (
        <Button className={controlStyles.cmpTooSmallAction} onClick={recover}>
          {action.label}
        </Button>
      )}
    </div>
  );
}

function clampContentZoom(z: number): number {
  return Math.max(CONTENT_MIN_ZOOM, Math.min(CONTENT_MAX_ZOOM, Math.round(z * 10) / 10));
}

// A changed zoom must never take away the controls that undo it (#4596): the window's own width
// decides, not the zoomed layout width `ew`, a zoomed window keeps the group even when its zoomed
// content falls back to a compact body, and a narrower zoomed window keeps it while its header still
// fits the reset.
function headerShowsZoom(
  fullBody: boolean,
  zoom: number,
  windowWidth: number,
  ew: number,
): boolean {
  if (zoom === 1)
    return fullBody && windowWidth - WINDOW_FRAME_BORDER_PX >= HEADER_ZOOM_MIN_WIDTH_PX;
  return (
    windowWidth - WINDOW_FRAME_BORDER_PX >= HEADER_ZOOM_MIN_WIDTH_PX ||
    ew >= HEADER_ZOOM_RESET_MIN_LAYOUT_PX
  );
}

function contentMaxWidthForZoom(zoom: number): string | undefined {
  if (zoom < 1) return undefined;
  const percentage = Math.round((100 / zoom) * 1000) / 1000;
  return `${String(percentage)}%`;
}

function shouldMaximizeFromHeaderDoubleClick(event: ReactMouseEvent<HTMLElement>): boolean {
  const target = event.target;
  if (target instanceof Element && target.closest("button,[role='button']") !== null) return false;
  const rect = event.currentTarget.getBoundingClientRect();
  const controlGutter = Math.min(HEADER_CONTROL_GUTTER_PX, rect.width / 2);
  return event.clientX < rect.right - controlGutter;
}

interface BodySelection {
  readonly mode: "full" | "mini" | "tiny";
  readonly node: ReactNode;
}

// S107 (#2725) — selectBody had 22 positional parameters. The 8 `linked*` fields are
// exactly the `LinkedContext` shape computed at the call site (see below), so this
// options object carries them as `linked` rather than re-flattening them (AGENTS.md
// §5 reuse-first) — `...linked` also matches `WindowRenderContext`'s linked* fields
// directly when building the render props below.
interface SelectBodyOptions {
  readonly windowId: string;
  readonly windowFrontmost: boolean;
  readonly suspended: boolean;
  readonly type: WindowType;
  readonly ew: number;
  readonly eh: number;
  readonly cfg: AppWindow["cfg"];
  readonly linked: LinkedContext;
  readonly selectedRoot: string | null;
  readonly activeRoot: string | null;
  readonly activeBinding: WorkspaceBinding | null;
  readonly activeInstance: WorkspaceInstance | null;
  readonly updateCfg: WindowRenderContext["updateCfg"];
  readonly openWindow: (type: WindowType, cfg?: AppWindow["cfg"]) => string | null;
  readonly focusWindow: (id: string) => void;
  readonly currentWindowStack: (() => readonly string[]) | undefined;
  readonly restoreWindow: ((id: string) => void) | undefined;
  readonly updateWindow: (id: string, patch: Partial<AppWindow>) => void;
  readonly updateWindowCfg: WindowRenderContext["updateWindowCfg"];
  readonly openEditorFile: WorkspaceApi["openEditorFile"];
}

function selectBody({
  windowId,
  windowFrontmost,
  suspended,
  type,
  ew,
  eh,
  cfg,
  linked,
  selectedRoot,
  activeRoot,
  activeBinding,
  activeInstance,
  updateCfg,
  openWindow,
  focusWindow,
  currentWindowStack,
  restoreWindow,
  updateWindow,
  updateWindowCfg,
  openEditorFile,
}: SelectBodyOptions): BodySelection {
  const def = WIN_TYPES[type];
  const typedCfg = cfg as WindowCfgByType[typeof type];
  if (type === "chat") {
    const compact = ew < 640;
    const minimalChat = ew < 360 || eh < 320;
    const footerControlsCompact = ew < 520;
    const controlsNarrow = footerControlsCompact;
    const workflowCompact = footerControlsCompact;
    const mini = ew < CHAT_MINI_W;
    return {
      mode: mini ? "mini" : "full",
      node: def.render(typedCfg, {
        windowId,
        suspended,
        mini,
        minimalChat,
        compact,
        controlsNarrow,
        workflowCompact,
        ...linked,
        selectedRoot,
        activeRoot,
        activeBinding,
        activeInstance,
        updateCfg,
        openWindow,
        focusWindow,
        currentWindowStack,
        restoreWindow,
        updateWindow,
        updateWindowCfg,
        openEditorFile,
      }),
    };
  }
  if (ew < def.tiny.w || eh < def.tiny.h) {
    return { mode: "tiny", node: null };
  }
  return {
    mode: "full",
    node: def.render(typedCfg, {
      windowId,
      ...(type === "coding" ? { windowFrontmost } : {}),
      ...linked,
      selectedRoot,
      activeRoot,
      activeBinding,
      activeInstance,
      updateCfg,
      openWindow,
      focusWindow,
      currentWindowStack,
      restoreWindow,
      updateWindow,
      updateWindowCfg,
      openEditorFile,
    }),
  };
}

// GEN-PERF-RENDER-003 — selectBody only ever branches on DISCRETE breakpoint flags
// derived from the continuous ew/eh (chat: compact<640, footerCompact<520,
// minimalChat<360||<320, mini<CHAT_MINI_W; generic: tiny<def.tiny.w||<def.tiny.h).
// Keying the body memo on raw ew/eh rebuilt the whole body subtree every resize
// frame; this signature changes ONLY when a breakpoint is actually crossed, so the
// body memo holds through a same-band resize and rebuilds on a band crossing.
function bodyBreakpointSignature(type: WindowType, ew: number, eh: number): string {
  if (type === "chat") {
    const compact = ew < 640 ? 1 : 0;
    const footerCompact = ew < 520 ? 1 : 0;
    const minimalChat = ew < 360 || eh < 320 ? 1 : 0;
    const mini = ew < CHAT_MINI_W ? 1 : 0;
    return `chat:${String(compact)}${String(footerCompact)}${String(minimalChat)}${String(mini)}`;
  }
  const def = WIN_TYPES[type];
  const tiny = ew < def.tiny.w || eh < def.tiny.h ? 1 : 0;
  return `gen:${String(tiny)}`;
}

function shouldAutoGrowWindow(type: WindowType, cfg: Record<string, unknown>): boolean {
  return (
    type === "figmaView" &&
    typeof cfg["selectedScreenIdsJson"] === "string" &&
    cfg["selectedScreenIdsJson"].length > 0
  );
}

function autoGrowContentKey(type: WindowType, cfg: Record<string, unknown>): string | null {
  if (!shouldAutoGrowWindow(type, cfg)) return null;
  const snapshotRunId = typeof cfg["snapshotRunId"] === "string" ? cfg["snapshotRunId"] : "";
  const selectedScreenIdsJson =
    typeof cfg["selectedScreenIdsJson"] === "string" ? cfg["selectedScreenIdsJson"] : "";
  const selectedScreenName =
    typeof cfg["selectedScreenName"] === "string" ? cfg["selectedScreenName"] : "";
  return `${snapshotRunId}\n${selectedScreenIdsJson}\n${selectedScreenName}`;
}

interface DragGeometry {
  readonly z: number;
  readonly vpx0: number;
  readonly vpy0: number;
  readonly vpw: number;
  readonly vph: number;
  readonly toWX: (cx: number) => number;
  readonly toWY: (cy: number) => number;
}

function makeDragGeometry(rect: DOMRect, view: View): DragGeometry {
  const z = view.zoom;
  const toWX = (cx: number): number => (cx - rect.left - view.x) / z;
  const toWY = (cy: number): number => (cy - rect.top - view.y) / z;
  return {
    z,
    vpx0: -view.x / z,
    vpy0: -view.y / z,
    vpw: rect.width / z,
    vph: rect.height / z,
    toWX,
    toWY,
  };
}

function detectSnapZone(
  px: number,
  py: number,
  geo: DragGeometry,
  threshold: number,
): "tl" | "tr" | "bl" | "br" | "left" | "right" | "maxi" | null {
  const nL = px - geo.vpx0 < threshold;
  const nR = geo.vpx0 + geo.vpw - px < threshold;
  const nT = py - geo.vpy0 < threshold;
  const nB = geo.vpy0 + geo.vph - py < threshold;
  if (nT && nL) return "tl";
  if (nT && nR) return "tr";
  if (nB && nL) return "bl";
  if (nB && nR) return "br";
  if (nL) return "left";
  if (nR) return "right";
  if (nT) return "maxi";
  return null;
}

interface DragSession {
  readonly winId: string;
  readonly offX: number;
  readonly offY: number;
  readonly W: number;
}

function requestDragFrame(flush: () => void): number {
  return typeof window.requestAnimationFrame === "function"
    ? window.requestAnimationFrame(flush)
    : window.setTimeout(flush, 0);
}

function cancelDragFrame(frame: number): void {
  if (typeof window.cancelAnimationFrame === "function") {
    window.cancelAnimationFrame(frame);
  } else {
    window.clearTimeout(frame);
  }
}

function cancelPendingDragFrame(frame: number | null): null {
  if (frame !== null) {
    cancelDragFrame(frame);
  }
  return null;
}

function attachDragListeners(
  api: WorkspaceApi,
  geo: DragGeometry,
  session: DragSession,
  onDragEnd?: (() => void) | undefined,
): void {
  const threshold = SNAP / geo.z;
  // Issue #1580 — coalesce raw pointermove to one commit per animation frame,
  // mirroring the resize path (scheduleResize/flushPendingResize). A raw move
  // fired setSnap + setWins (and, transitively, the localStorage/server persist
  // effects) on EVERY pointer event — up to 120-240 Hz on high-rate mice — which
  // is the dominant cost behind the "slower when moving windows" report.
  let pendingX = 0;
  let pendingY = 0;
  let pendingZone: ReturnType<typeof detectSnapZone> = null;
  let hasPending = false;
  let lastX: number | null = null;
  let lastY: number | null = null;
  // `undefined` (not null) so the very first flush always emits a zone, matching
  // the old "setSnap on every move" baseline at gesture start.
  let lastZone: ReturnType<typeof detectSnapZone> | undefined;
  let frame: number | null = null;
  const flush = (): void => {
    frame = null;
    if (!hasPending) return;
    hasPending = false;
    if (pendingZone !== lastZone) {
      lastZone = pendingZone;
      api.setSnap(pendingZone);
    }
    if (pendingX !== lastX || pendingY !== lastY) {
      lastX = pendingX;
      lastY = pendingY;
      api.update(session.winId, { x: pendingX, y: pendingY });
    }
  };
  const schedule = (): void => {
    if (frame !== null) return;
    frame = requestDragFrame(flush);
  };
  const move = (ev: PointerEvent): void => {
    const px = geo.toWX(ev.clientX);
    const py = geo.toWY(ev.clientY);
    let nx = px - session.offX;
    let ny = py - session.offY;
    const clamped = clampWorkspaceWindowOrigin(
      { x: nx, y: ny, w: session.W },
      { x: geo.vpx0, y: geo.vpy0, w: geo.vpw, h: geo.vph },
    );
    nx = clamped.x;
    ny = clamped.y;
    pendingX = nx;
    pendingY = ny;
    pendingZone = detectSnapZone(px, py, geo, threshold);
    hasPending = true;
    schedule();
  };
  const up = (): void => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", up);
    // Flush the final position synchronously BEFORE commitSnap so a free drag's
    // last coordinates are applied; commitSnap then overrides them only when a
    // snap zone is armed (it is a no-op for free drags). Cancel the scheduled
    // frame first so flush() cannot also run on the next tick.
    frame = cancelPendingDragFrame(frame);
    flush();
    api.commitSnap(session.winId);
    releaseBodyStyle();
    onDragEnd?.();
  };
  // Audit C362 — the move listeners run on window without pointer capture, so a
  // fast drag leaves the header and the cursor flickered to default/text over
  // other surfaces. Pin the grabbing cursor globally for the gesture via the shared ref-counted
  // helper so a concurrent pan/drag does not clobber the restore order (up() releases).
  const releaseBodyStyle = acquireGrabbingBodyStyle();
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", up);
}

function attachGroupDragListeners(
  api: WorkspaceApi,
  geo: DragGeometry,
  startClientX: number,
  startClientY: number,
  onDragEnd?: (() => void) | undefined,
): void {
  let lastX = geo.toWX(startClientX);
  let lastY = geo.toWY(startClientY);
  let pendingX = lastX;
  let pendingY = lastY;
  let hasPending = false;
  let frame: number | null = null;
  const flush = (): void => {
    frame = null;
    if (!hasPending) return;
    hasPending = false;
    const dx = pendingX - lastX;
    const dy = pendingY - lastY;
    if (dx !== 0 || dy !== 0) {
      const applied = api.moveSelectedWindowsBy(dx, dy);
      lastX += applied.dx;
      lastY += applied.dy;
    }
  };
  const schedule = (): void => {
    if (frame !== null) return;
    frame = requestDragFrame(flush);
  };
  const move = (ev: PointerEvent): void => {
    pendingX = geo.toWX(ev.clientX);
    pendingY = geo.toWY(ev.clientY);
    hasPending = true;
    schedule();
  };
  const up = (): void => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", up);
    frame = cancelPendingDragFrame(frame);
    flush();
    releaseBodyStyle();
    onDragEnd?.();
  };
  const releaseBodyStyle = acquireGrabbingBodyStyle();
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", up);
}

function resizeCursor(dir: Handle): string {
  if (dir === "n" || dir === "s") return "ns-resize";
  if (dir === "e" || dir === "w") return "ew-resize";
  if (dir === "ne" || dir === "sw") return "nesw-resize";
  return "nwse-resize";
}

interface ResizeStart {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

function sameResizeGeometry(a: ResizeStart, b: ResizeStart): boolean {
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

function applyResizeDelta(
  start: ResizeStart,
  dir: Handle,
  dx: number,
  dy: number,
  type: WindowType,
): { x: number; y: number; w: number; h: number } {
  let { x, y, w, h } = start;
  if (dir.includes("e")) w = start.w + dx;
  if (dir.includes("s")) h = start.h + dy;
  if (dir.includes("w")) {
    w = start.w - dx;
    x = start.x + dx;
  }
  if (dir.includes("n")) {
    h = start.h - dy;
    y = start.y + dy;
  }
  const mn = WIN_TYPES[type].min;
  const minW = mn.w > 0 ? mn.w : MIN_W_FALLBACK;
  const minH = mn.h > 0 ? mn.h : MIN_H_FALLBACK;
  if (w < minW) {
    if (dir.includes("w")) x -= minW - w;
    w = minW;
  }
  if (h < minH) {
    if (dir.includes("n")) y -= minH - h;
    h = minH;
  }
  return { x, y, w, h };
}

interface ResizeGestureConfig {
  readonly winId: string;
  readonly type: WindowType;
  readonly dir: Handle;
  readonly start: ResizeStart;
  readonly sx: number;
  readonly sy: number;
  readonly zoom: number;
}

// Mirrors attachDragListeners/attachGroupDragListeners above: the resize pointer
// session (rAF-coalesced commit, cursor pin/restore, listener teardown) lives here
// as a module-scope helper instead of an inline closure tree in startResize, so the
// gesture logic is a plain function of its explicit inputs rather than nested
// closures over the component's render scope. `resizeCleanupRef` is passed through
// so the returned/stored cleanup can null out the ref exactly when IT is still the
// active session (same identity guard the inline version used).
function attachResizeListeners(
  api: WorkspaceApi,
  config: ResizeGestureConfig,
  suppressAutoGrowForManualResize: () => void,
  resizeCleanupRef: CurrentRef<((flushPending?: boolean) => void) | null>,
): void {
  const { winId, type, dir, start, sx, sy, zoom } = config;
  let last = start;
  const previousCursor = document.body.style.cursor;
  let active = true;
  let pending: ResizeStart | null = null;
  let frame: number | null = null;
  const flushPendingResize = (): void => {
    frame = null;
    if (pending === null) return;
    const next = pending;
    pending = null;
    if (sameResizeGeometry(last, next)) return;
    last = next;
    api.update(winId, { ...next, max: false });
  };
  const cancelScheduledResize = (): void => {
    if (frame === null) return;
    cancelDragFrame(frame);
    frame = null;
  };
  const scheduleResize = (next: ResizeStart): void => {
    if (pending !== null && sameResizeGeometry(pending, next)) return;
    if (pending === null && sameResizeGeometry(last, next)) return;
    suppressAutoGrowForManualResize();
    pending = next;
    if (frame !== null) return;
    frame = requestDragFrame(flushPendingResize);
  };
  const schedulePendingFlush = (): void => {
    if (pending === null || frame !== null) return;
    frame = requestDragFrame(flushPendingResize);
  };
  const cleanup = (flushPending = false): void => {
    if (!active) return;
    active = false;
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", end);
    window.removeEventListener("pointercancel", end);
    window.removeEventListener("blur", end);
    if (flushPending) {
      schedulePendingFlush();
    } else {
      cancelScheduledResize();
      pending = null;
    }
    document.body.style.cursor = previousCursor;
    if (resizeCleanupRef.current === cleanup) resizeCleanupRef.current = null;
  };
  const end = (): void => {
    cleanup(true);
  };
  const move = (ev: PointerEvent): void => {
    if (!active) return;
    if (ev.buttons === 0) {
      cleanup(true);
      return;
    }
    const dx = (ev.clientX - sx) / zoom;
    const dy = (ev.clientY - sy) / zoom;
    const next = applyResizeDelta(start, dir, dx, dy, type);
    scheduleResize(next);
  };
  document.body.style.cursor = resizeCursor(dir);
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", end);
  window.addEventListener("pointercancel", end);
  window.addEventListener("blur", end);
  resizeCleanupRef.current = cleanup;
}

// Frozen shared empty so a window with no linked context of a given kind always
// yields the SAME array identity — required for the body useMemo below to hold
// across re-renders (issue #1580).
const EMPTY_STRINGS: readonly string[] = Object.freeze([]);
const EMPTY_GIT_CHANGE_COMPARISONS: readonly WorkspaceLinkedGitChangeComparison[] = Object.freeze(
  [],
);

interface LinkedContext {
  readonly linkedRoot: string | null;
  readonly linkedFilePath: string | undefined;
  readonly linkedRoots: readonly string[];
  readonly linkedCapsuleIds: readonly string[];
  readonly linkedCapsuleSetIds: readonly string[];
  readonly linkedFigmaSnapshotRunIds: readonly string[];
  readonly linkedFigmaSnapshotSources:
    readonly QualityIntelligenceFigmaSnapshotSource[] | undefined;
  readonly linkedImageSources: readonly QualityIntelligenceImageSource[] | undefined;
  readonly linkedGitChangeComparisons: readonly WorkspaceLinkedGitChangeComparison[] | undefined;
}

// Shared "no linked context" identity. A window with no connected sources resolves
// to this exact object on every recompute, so a `linkRevision` bump elsewhere does
// NOT churn its body memo — only windows that actually carry cross-window context
// rebuild on a context change (issue #1580).
const EMPTY_LINKED: LinkedContext = Object.freeze({
  linkedRoot: null,
  linkedFilePath: undefined,
  linkedRoots: EMPTY_STRINGS,
  linkedCapsuleIds: EMPTY_STRINGS,
  linkedCapsuleSetIds: EMPTY_STRINGS,
  linkedFigmaSnapshotRunIds: EMPTY_STRINGS,
  linkedFigmaSnapshotSources: undefined,
  linkedImageSources: undefined,
  linkedGitChangeComparisons: undefined,
});

function isEmptyLinkedContext(c: LinkedContext): boolean {
  return c.linkedRoot === null && c.linkedFilePath === undefined && !hasLinkedArrayContext(c);
}

function hasArrayItems(value: readonly unknown[] | undefined): boolean {
  return value !== undefined && value.length > 0;
}

function hasLinkedArrayContext(c: LinkedContext): boolean {
  return [
    c.linkedRoots,
    c.linkedCapsuleIds,
    c.linkedCapsuleSetIds,
    c.linkedFigmaSnapshotRunIds,
    c.linkedFigmaSnapshotSources,
    c.linkedImageSources,
    c.linkedGitChangeComparisons,
  ].some(hasArrayItems);
}

// Resolve linkedRoots per window type: the multi-root types read the full linked-roots
// list, everything else falls back to its single linkedRoot (or none).
function resolveLinkedRoots(
  type: WindowType,
  linkedRoot: string | null,
  api: WorkspaceApi,
  id: string,
): readonly string[] {
  if (type === "quality" || type === "promptEnhancer") return api.linkedAllFilesRoots(id);
  if (linkedRoot !== null) return [linkedRoot];
  return EMPTY_STRINGS;
}

function resolveConnectorContext(
  api: WorkspaceApi,
  type: WindowType,
  id: string,
): {
  readonly linkedCapsuleIds: readonly string[];
  readonly linkedCapsuleSetIds: readonly string[];
} {
  if (type !== "quality" && type !== "editor") {
    return { linkedCapsuleIds: EMPTY_STRINGS, linkedCapsuleSetIds: EMPTY_STRINGS };
  }
  return {
    linkedCapsuleIds: api.linkedConnectorCapsuleIds(id),
    linkedCapsuleSetIds: api.linkedConnectorCapsuleSetIds(id),
  };
}

function resolveQualitySources(
  api: WorkspaceApi,
  type: WindowType,
  id: string,
): {
  readonly linkedFigmaSnapshotRunIds: readonly string[];
  readonly linkedFigmaSnapshotSources:
    readonly QualityIntelligenceFigmaSnapshotSource[] | undefined;
  readonly linkedImageSources: readonly QualityIntelligenceImageSource[] | undefined;
} {
  if (type !== "quality") {
    return {
      linkedFigmaSnapshotRunIds: EMPTY_STRINGS,
      linkedFigmaSnapshotSources: undefined,
      linkedImageSources: undefined,
    };
  }
  return {
    linkedFigmaSnapshotRunIds: api.linkedFigmaSnapshotRunIds(id),
    linkedFigmaSnapshotSources: api.linkedFigmaSnapshotSources?.(id),
    linkedImageSources: api.linkedImageSources?.(id),
  };
}

function resolveGitChangeComparisons(
  api: WorkspaceApi,
  type: WindowType,
  id: string,
): readonly WorkspaceLinkedGitChangeComparison[] | undefined {
  if (type !== "chat") return undefined;
  return api.linkedGitChangeComparisons?.(id) ?? EMPTY_GIT_CHANGE_COMPARISONS;
}

// Resolve every cross-window linked* context a window of `type` reads. Pulled out
// of the render body so it can be wrapped in a single useMemo keyed on the link
// revision — the resolvers each scan conns+wins, so re-running them on every
// geometry/pan/zoom frame was a per-window O(conns) tax (issue #1580).
function computeLinkedContext(api: WorkspaceApi, type: WindowType, id: string): LinkedContext {
  const readsFilesContext = receivesFilesContext(type);
  const readsFocusedFileContext = receivesFocusedFileContext(type);
  const linkedRoot = readsFilesContext ? api.linkedFilesRoot(id) : null;
  const linkedFilePath = readsFocusedFileContext
    ? api.linkedFilesContext(id)?.activeFilePath
    : undefined;
  const linkedRoots = resolveLinkedRoots(type, linkedRoot, api, id);
  const connectorContext = resolveConnectorContext(api, type, id);
  const qualitySources = resolveQualitySources(api, type, id);
  const linkedGitChangeComparisons = resolveGitChangeComparisons(api, type, id);
  const resolved: LinkedContext = {
    linkedRoot,
    linkedFilePath,
    linkedRoots,
    ...connectorContext,
    ...qualitySources,
    linkedGitChangeComparisons,
  };
  return isEmptyLinkedContext(resolved) ? EMPTY_LINKED : resolved;
}

function accessibleWindowLabel(
  title: string,
  subtitle: string | null,
  selected: boolean,
  t: I18nTranslate,
): string {
  const label = subtitle === null ? title : `${title} — ${subtitle}`;
  return selected ? t("workspace.window.selectedLabel", { label }) : label;
}

function portEdgeLabel(port: Port, t: I18nTranslate): string {
  switch (port) {
    case "t":
      return t("window.edge.top");
    case "r":
      return t("window.edge.right");
    case "b":
      return t("window.edge.bottom");
    case "l":
      return t("window.edge.left");
  }
}

function booleanDataAttribute(value: boolean): "true" | undefined {
  return value ? "true" : undefined;
}

// Raise counter across ALL frames: a pending delayed focus yields to any later interaction.
let windowInteractionCount = 0;

// EVERY direct window-raising interaction that bypasses activateWindowForTarget (resize grips,
// the maximize control) must advance the counter AT PRESS TIME. Those handlers suppress or
// bypass the browser's default focus move, so DOM focus can stay inside a previously armed
// text-entry target — the token advance is then the only thing stopping that pending delayed
// raise from re-raising the old window over the one the user is interacting with (PR #3212).
function noteWindowInteraction(): void {
  windowInteractionCount += 1;
}

// Direct user-interaction raises outside activateWindowForTarget (resize grips) count the
// interaction and raise in one step, at the press that starts the gesture.
function raiseWindowForInteraction(api: WorkspaceApi, id: string): void {
  noteWindowInteraction();
  api.focus(id);
}

// Audit C061 / WCAG 2.4.11 is about TABBING into a lower, overlapped window: the focused control
// must not stay hidden behind the top window. It is not about focus a window's own content takes
// while it initializes. Monaco mounting, a workspace-trust banner or a dialog autofocusing all fire
// the same capture-phase focus event, and raising on those let a still-loading window jump over the
// window the user had moved to in the meantime — observed as a "Close Files window" click that
// could never land because the editor kept re-raising itself over it.
//
// Only a recorded Tab traversal requests a keyboard raise. Programmatic focus from a closing
// palette, the document body or a null relatedTarget is not evidence of a user switching windows.
function raisesOnKeyboardFocus(): boolean {
  return (
    typeof document !== "undefined" && document.documentElement.dataset.inputModality === "keyboard"
  );
}

function deferredKeyboardFocusStillOwnsWindow(frame: HTMLElement, interaction: number): boolean {
  return (
    frame.isConnected &&
    frame.closest("[inert]") === null &&
    windowInteractionCount === interaction &&
    frame.contains(document.activeElement)
  );
}

function deferKeyboardWindowRaise(frame: HTMLElement, api: WorkspaceApi, id: string): void {
  const interaction = windowInteractionCount;
  window.setTimeout(() => {
    if (!deferredKeyboardFocusStillOwnsWindow(frame, interaction)) {
      reportClientDiagnostic("workspace-window: deferred keyboard focus superseded", {
        kind: "other",
      });
      return;
    }
    api.focus(id);
  }, 0);
}

function delayedFocusStillTargetsWindow(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return true;
  const activeElement = document.activeElement;
  if (activeElement === null || activeElement === document.body) return true;
  return target.closest(".window")?.contains(activeElement) === true;
}

function focusOpenedWindow(id: string): void {
  noteWindowInteraction();
  const armedInteraction = windowInteractionCount;
  requestAnimationFrame(() => {
    if (windowInteractionCount !== armedInteraction) return;
    const opened = document.querySelector<HTMLElement>(
      `.window[data-window-id="${CSS.escape(id)}"]`,
    );
    if (opened !== null && !opened.contains(document.activeElement)) {
      opened.focus({ preventScroll: true });
    }
  });
}

function resizeHandlesAllowed(maximized: boolean, layoutLocked: boolean): boolean {
  return !maximized && !layoutLocked;
}

interface WindowBodyViewport {
  readonly width: number;
  readonly height: number;
  readonly zoom: number;
  readonly overflow: "hidden" | "auto" | undefined;
}

function windowBodyViewport(
  win: AppWindow,
  mode: BodySelection["mode"],
  width: number,
  height: number,
  zoom: number,
): WindowBodyViewport {
  if (mode === "tiny") {
    // Keep the recovery panel and its chrome reachable at the frame's unscaled size.
    return {
      width: win.w - WINDOW_FRAME_BORDER_PX,
      height: win.h - WINDOW_FRAME_BORDER_PX,
      zoom: 1,
      overflow: "auto",
    };
  }
  // Dense working surfaces own the scroll for the chat log and the Git file list, diff and history.
  const ownsScroll = mode === "full" && (win.type === "chat" || win.type === "governedGit");
  return { width, height, zoom, overflow: ownsScroll ? "hidden" : undefined };
}

/** WebKit alone: Chromium's own user agent also names AppleWebKit, but beside Chrome. */
function leavesSkippedContentBlank(userAgent: string = globalThis.navigator.userAgent): boolean {
  return userAgent.includes("AppleWebKit/") && !/Chrom(?:e|ium)\//u.test(userAgent);
}

function windowBodyStyle(
  enableContentVisibility: boolean,
  width: number,
  height: number,
  overflow: "hidden" | "auto" | undefined,
): CSSProperties {
  return {
    contain: "layout style paint",
    ...(enableContentVisibility
      ? {
          contentVisibility: "auto",
          containIntrinsicSize: `${String(Math.round(width))}px ${String(Math.round(height))}px`,
        }
      : {}),
    ...(overflow === undefined ? {} : { overflow }),
  };
}

// The restoration only rescues focus that the removal dropped to <body>. Focus that a person (or an
// automation) placed on a surviving control before the next frame stays there: a click into the
// Chat composer right after closing a window must not lose the text typed next.
function focusMovedSince(origin: Element | null): boolean {
  const current = document.activeElement;
  return current !== null && current !== document.body && current !== origin && current.isConnected;
}

const NO_CONTENT_FLOOR = { w: 0, h: 0 } as const;

// A compact frame keeps its body mounted as if it had the window type's smallest size. Only the
// height is also laid out at that size: the width follows the frame, so content reflows at 320 px
// instead of running out of the screen (WCAG 1.4.10).
function contentFloor(
  compact: boolean,
  tiny: { readonly w: number; readonly h: number },
): { readonly w: number; readonly h: number } {
  return compact ? tiny : NO_CONTENT_FLOOR;
}

// `linkRevision` only feeds the React.memo comparison and the linked-context
// useMemo dependency below — it carries the "some other window's connection or
// cfg changed" signal so this window refreshes its derived cross-window context
// without re-rendering on every geometry/pan/zoom frame (issue #1580).
function WindowFrameImpl({
  win,
  top,
  connState,
  api,
  wsRef,
  layoutLocked: locked = false,
  selected = false,
  selectedWindowCount = 0,
  linkRevision,
}: WindowFrameProps): ReactNode {
  const t = useTranslate();
  const compact = win.compactFrame === true;
  const layoutLocked = locked || compact;
  const def = WIN_TYPES[win.type];
  const canStartConnection = hasConnectablePeer(win.type);
  const Icon = Icons[def.icon];
  // Issue #446 — the active task-workspace binding (null when no provider is mounted or unbound). It
  // is the single retarget choke point threaded into every window's render context below.
  const activeWorkspace = useOptionalActiveWorkspace();
  const activeProject = useOptionalChatSessionProject();
  const selectedRoot = startingProjectRoot(activeProject);
  const activeRoot = activeWorkspace?.activeRoot ?? null;
  const activeBinding = activeWorkspace?.activeBinding ?? null;
  const activeInstance = activeWorkspace?.activeInstance ?? null;
  const [draggingWindow, setDraggingWindow] = useState(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const resizeCleanupRef = useRef<((flushPending?: boolean) => void) | null>(null);
  const autoGrowSuppressedKeyRef = useRef<string | null>(null);
  const zoom = win.zoom ?? 1;
  const currentAutoGrowContentKey = autoGrowContentKey(win.type, win.cfg);
  // Cross-window linked* context: recompute only when this window's identity/type
  // changes or `linkRevision` signals a connection/cfg change elsewhere — NOT on a
  // pan/zoom/drag frame (issue #1580). api is referentially stable.
  const linked = useMemo<LinkedContext>(
    () => computeLinkedContext(api, win.type, win.id),
    // `linkRevision` is an intentional invalidation key, not a read value: the
    // resolvers inside read conns+wins through the stable `api`, which eslint
    // cannot see, so the revision is what tells this memo "recompute now".
    // eslint-disable-next-line react-hooks/exhaustive-deps -- linkRevision is the cross-window invalidation signal
    [api, win.type, win.id, linkRevision],
  );
  const contentWidth =
    Math.round((Math.max(0, win.w - WINDOW_FRAME_BORDER_PX) / zoom) * 1000) / 1000;
  const contentHeight =
    Math.round((Math.max(0, win.h - WINDOW_FRAME_BORDER_PX) / zoom) * 1000) / 1000;
  // At high page zoom the viewport itself can be smaller than the recovery threshold.
  // Keep the live body mounted and let the frame scroll down to the rest of its controls.
  const floor = contentFloor(compact, def.tiny);
  const ew = Math.max(contentWidth, floor.w);
  const eh = Math.max(contentHeight, floor.h);
  // Read the live cfg through a ref so `updateCfg` keeps a STABLE identity across cfg changes
  // (GEN-PERF-WIDGET-001): consumers that pass updateCfg into an effect's dep array (e.g. the PDF
  // citation preview's document-load effect) no longer see a new identity on every view-only cfg
  // write. Each callback advances the pending cfg immediately; the next parent render remains
  // authoritative. Multiple widget callbacks in one commit must not restore older root fields.
  const cfgRef = useRef(win.cfg);
  cfgRef.current = win.cfg;
  const updateCfg = useCallback<WindowRenderContext["updateCfg"]>(
    (patch, accepts) => {
      if (api.updateCfgIf !== undefined) {
        api.updateCfgIf(win.id, patch, accepts);
        return;
      }
      if (accepts !== undefined) return;
      const cfg = { ...cfgRef.current, ...patch };
      cfgRef.current = cfg;
      api.update(win.id, { cfg });
    },
    [api, win.id],
  );
  const openWindow = useCallback(
    (type: WindowType, cfg?: AppWindow["cfg"]): string | null => {
      const id = api.add(type, cfg);
      // #3390: a window opened from inside another window receives focus, as on any desktop. The
      // opener's own deferred raise (see `activateWindowForTarget`) yields to wherever focus has
      // moved, so the new window also stays on top instead of landing behind its opener. Deferred
      // one frame: the element exists only after React has committed the added window.
      if (id !== null) {
        focusOpenedWindow(id);
      }
      return id;
    },
    [api],
  );
  const openEditorFile = useCallback<WorkspaceApi["openEditorFile"]>(
    (request) => {
      const result = api.openEditorFile(request);
      if (result.ok) focusOpenedWindow(result.windowId);
      return result;
    },
    [api],
  );
  const focusWindow = useCallback((id: string): void => api.focus(id), [api]);
  const currentWindowStack = api.currentWindowStack;
  const restoreWindow = useCallback((id: string): void => api.restore(id), [api]);
  const updateWindow = useCallback(
    (id: string, patch: Partial<AppWindow>): void => api.update(id, patch),
    [api],
  );
  const updateWindowCfg = useCallback<WindowRenderContext["updateWindowCfg"]>(
    (id, patch) => api.updateCfgIf?.(id, patch),
    [api],
  );
  // Build the body element tree only when an input that actually shapes it changes.
  // `linked` is now a stable object and win.cfg is the content source — so a drag
  // (x/y only) no longer rebuilds the chat/Monaco subtree (issue #1580). ew/eh drive
  // the chat/tiny breakpoints, but only their DISCRETE crossings matter, so the memo
  // keys on bodyBreakpointSignature (GEN-PERF-RENDER-003) rather than the continuous
  // ew/eh — a sub-pixel resize within the same band no longer rebuilds the body.
  const bodyBreakpoints = bodyBreakpointSignature(win.type, ew, eh);
  const windowFrontmost = win.type === "coding" && top && win.minimized !== true;
  const { mode: bodyMode, node: body } = useMemo(
    () =>
      selectBody({
        windowId: win.id,
        windowFrontmost,
        suspended: win.minimized === true,
        type: win.type,
        ew,
        eh,
        cfg: win.cfg,
        linked,
        selectedRoot,
        activeRoot,
        activeBinding,
        activeInstance,
        updateCfg,
        openWindow,
        focusWindow,
        currentWindowStack,
        restoreWindow,
        updateWindow,
        updateWindowCfg,
        openEditorFile,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- ew/eh intentionally excluded; bodyBreakpoints is their discrete-crossing proxy (GEN-PERF-RENDER-003) so a same-band resize does not rebuild the body
    [
      win.id,
      windowFrontmost,
      win.minimized,
      win.type,
      win.cfg,
      bodyBreakpoints,
      linked,
      selectedRoot,
      activeRoot,
      activeBinding,
      activeInstance,
      updateCfg,
      openWindow,
      focusWindow,
      currentWindowStack,
      restoreWindow,
      updateWindow,
      updateWindowCfg,
      openEditorFile,
    ],
  );

  const setZoom = useCallback(
    (z: number): void => api.update(win.id, { zoom: clampContentZoom(z) }),
    [api, win.id],
  );

  useEffect(() => {
    if (autoGrowSuppressedKeyRef.current !== currentAutoGrowContentKey) {
      autoGrowSuppressedKeyRef.current = null;
    }
  }, [currentAutoGrowContentKey]);

  const suppressAutoGrowForManualResize = useCallback((): void => {
    if (currentAutoGrowContentKey !== null) {
      autoGrowSuppressedKeyRef.current = currentAutoGrowContentKey;
    }
  }, [currentAutoGrowContentKey]);

  useEffect(() => {
    if (
      !autoGrowLayoutAllowed(
        layoutLocked,
        shouldAutoGrowWindow(win.type, win.cfg),
        win.max,
        bodyMode,
      )
    )
      return;
    if (currentAutoGrowContentKey === null) return;
    const body = bodyRef.current;
    if (body === null) return;
    let frame: number | null = null;
    const measure = (): void => {
      frame = null;
      if (autoGrowSuppressedKeyRef.current === currentAutoGrowContentKey) return;
      const overflow = body.scrollHeight - body.clientHeight;
      if (overflow <= AUTO_GROW_EPSILON_PX) return;
      const nextHeight = Math.ceil(win.h + overflow);
      if (nextHeight <= win.h + AUTO_GROW_EPSILON_PX) return;
      api.update(win.id, { h: nextHeight });
    };
    const schedule = (): void => {
      if (frame !== null) return;
      frame =
        typeof window.requestAnimationFrame === "function"
          ? window.requestAnimationFrame(measure)
          : window.setTimeout(measure, 0);
    };
    schedule();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    observer?.observe(body);
    const firstChild = body.firstElementChild;
    if (firstChild !== null) observer?.observe(firstChild);
    return () => {
      if (frame !== null) {
        if (typeof window.cancelAnimationFrame === "function") {
          window.cancelAnimationFrame(frame);
        } else {
          window.clearTimeout(frame);
        }
      }
      observer?.disconnect();
    };
  }, [
    api,
    bodyMode,
    currentAutoGrowContentKey,
    layoutLocked,
    win.cfg,
    win.h,
    win.id,
    win.max,
    win.type,
  ]);

  useEffect(
    () => () => {
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
    },
    [],
  );

  const activateWindowForTarget = useCallback(
    (target: EventTarget | null): void => {
      windowInteractionCount += 1;
      if (isTextEntryTarget(target)) {
        const armedInteraction = windowInteractionCount;
        window.setTimeout((): void => {
          // The delay preserves text selection, but a later click may have moved focus to another
          // window. Never let this stale callback raise the old window over the user's new target.
          // The counter catches later interactions whose preventDefault() left DOM focus here.
          if (windowInteractionCount !== armedInteraction) return;
          if (delayedFocusStillTargetsWindow(target)) api.activateWindow(win.id);
        }, 180);
        return;
      }
      if (isInteractiveControlTarget(target)) {
        const armedInteraction = windowInteractionCount;
        window.setTimeout(() => {
          // #3390: a control inside this window may itself have opened ANOTHER window, which
          // took focus and the top of the stack in the meantime. Raising this window regardless
          // put the Coding Workbench back over the Pull Request window its own "Review exact
          // draft" had just opened, every time -- the same guard the text-entry branch applies.
          if (windowInteractionCount !== armedInteraction) return;
          if (delayedFocusStillTargetsWindow(target)) api.activateWindow(win.id);
        }, 0);
        return;
      }
      api.activateWindow(win.id);
    },
    [api, win.id],
  );

  const onHeaderPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLElement>): void => {
      if (layoutLocked || !isWindowDragPointer(e)) return;
      // When this window is a valid drop target for an in-flight connect, the
      // bubbling onPointerDown on <section> below confirms the link — don't
      // also start a header-drag, which would tear the window away from the
      // user's cursor mid-click.
      if (connState === "valid") return;
      e.preventDefault();
      e.stopPropagation();
      const el = wsRef.current;
      if (el === null) return;
      const rect = el.getBoundingClientRect();
      // Issue #1580 — read the live view at gesture-start through the stable api
      // accessor instead of a per-frame `view` prop; the value is byte-identical
      // to what the prop held at this instant.
      const geo = makeDragGeometry(rect, api.currentView());
      if (selected && selectedWindowCount > 1 && !win.max) {
        setDraggingWindow(true);
        attachGroupDragListeners(api, geo, e.clientX, e.clientY, () => setDraggingWindow(false));
        return;
      }
      activateWindowForTarget(e.target);
      const wasMax = win.max;
      const restoredW = wasMax ? (win.prev?.w ?? 480) : win.w;
      const restoredH = wasMax ? (win.prev?.h ?? 360) : win.h;
      const offX = wasMax ? restoredW / 2 : geo.toWX(e.clientX) - win.x;
      const offY = wasMax ? 18 : geo.toWY(e.clientY) - win.y;
      if (wasMax) api.update(win.id, { max: false, w: restoredW, h: restoredH });
      setDraggingWindow(true);
      attachDragListeners(api, geo, { winId: win.id, offX, offY, W: restoredW }, () =>
        setDraggingWindow(false),
      );
    },
    [
      api,
      win.id,
      win.x,
      win.y,
      win.w,
      win.h,
      win.max,
      win.prev,
      wsRef,
      connState,
      selected,
      selectedWindowCount,
      layoutLocked,
      activateWindowForTarget,
    ],
  );

  const startResize = useCallback(
    (dir: Handle) =>
      (e: ReactPointerEvent<HTMLDivElement>): void => {
        if (layoutLocked || !isPrimaryActivationPointer(e)) return;
        e.preventDefault();
        e.stopPropagation();
        resizeCleanupRef.current?.();
        resizeCleanupRef.current = null;
        raiseWindowForInteraction(api, win.id);
        attachResizeListeners(
          api,
          {
            winId: win.id,
            type: win.type,
            dir,
            start: { x: win.x, y: win.y, w: win.w, h: win.h },
            sx: e.clientX,
            sy: e.clientY,
            zoom: api.currentView().zoom,
          },
          suppressAutoGrowForManualResize,
          resizeCleanupRef,
        );
      },
    [
      api,
      layoutLocked,
      win.id,
      win.x,
      win.y,
      win.w,
      win.h,
      win.type,
      suppressAutoGrowForManualResize,
    ],
  );

  // Stop propagation BEFORE delegating, so the parent .window's onPointerDown
  // (focus + drag) cannot race with the port-initiated connect handshake.
  const startPortConnect = useCallback(
    (
      target: HTMLButtonElement,
      event: ReactPointerEvent<HTMLButtonElement> | ReactKeyboardEvent<HTMLButtonElement>,
    ): void => {
      const rect = target.getBoundingClientRect();
      api.startConnect(win.id, {
        clientX: "clientX" in event ? event.clientX : rect.left + rect.width / 2,
        clientY: "clientY" in event ? event.clientY : rect.top + rect.height / 2,
        preventDefault: () => event.preventDefault(),
        stopPropagation: () => event.stopPropagation(),
      } as ReactPointerEvent<Element>);
    },
    [api, win.id],
  );

  const onPortPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLButtonElement>): void => {
      if (!isPrimaryActivationPointer(e)) return;
      e.preventDefault();
      e.stopPropagation();
      startPortConnect(e.currentTarget, e);
    },
    [startPortConnect],
  );

  const onPortKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLButtonElement>): void => {
      if (e.key !== "Enter" && e.key !== " " && e.key !== "Spacebar") return;
      // Keyboard completion of click-to-connect (WCAG 2.1.1, audit C004):
      // when this window is a valid target of an in-flight connect, Enter or
      // Space on its port confirms the link — mirroring the pointer path —
      // instead of starting a new flow from this window. confirmConnect only
      // reads preventDefault/stopPropagation off the event, so the same
      // adapter cast used by startPortConnect is safe here.
      if (connState === "valid") {
        api.confirmConnect(win.id, {
          preventDefault: () => e.preventDefault(),
          stopPropagation: () => e.stopPropagation(),
        } as ReactPointerEvent<Element>);
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      startPortConnect(e.currentTarget, e);
    },
    [startPortConnect, connState, api, win.id],
  );

  // Audit C148 / GEN-UI-FOCUS-012 — closing or minimizing a window removed the
  // focused control from the DOM and dropped keyboard focus to <body>; the user had
  // to re-tab from the top of the document. After the mutation commits, move focus
  // deterministically to a still-connected window section (focusable via
  // tabIndex={-1}) or the New-window FAB, and never leave it on <body>.
  //
  // Common case (this window is the TOP window): re-query the new frontmost window
  // after the close — the window beneath rises to data-top and receives focus.
  //
  // Non-top case: this window is NOT the frontmost, so closing it does not change
  // which window is on top. Capture that frontmost window at interaction time and
  // prefer restoring focus to it — re-querying after the mutation can transiently
  // miss it while React re-commits data-top. Fall back to the post-mutation
  // next-top window, then to the focusable workspace surface (the last window
  // closed), and finally to any surviving window, so focus never lands on <body>.
  const restoreFocusAfterRemoval = useCallback((): void => {
    const priorTop = top ? null : document.querySelector<HTMLElement>('.window[data-top="true"]');
    const origin = document.activeElement;
    requestAnimationFrame(() => {
      if (focusMovedSince(origin)) {
        reportClientDiagnostic("workspace-window: close focus restoration superseded", {
          kind: "other",
        });
        return;
      }
      const target =
        (priorTop?.isConnected ? priorTop : null) ??
        document.querySelector<HTMLElement>('.window[data-top="true"]') ??
        document.querySelector<HTMLElement>("main.workspace") ??
        document.querySelector<HTMLElement>(".window[data-window-id]");
      target?.focus({ preventScroll: true });
    });
  }, [top]);

  const closeWithFocusRestore = useCallback((): void => {
    api.close(win.id);
    restoreFocusAfterRemoval();
  }, [api, win.id, restoreFocusAfterRemoval]);

  const minimizeWithFocusRestore = useCallback((): void => {
    api.minimize(win.id);
    restoreFocusAfterRemoval();
  }, [api, win.id, restoreFocusAfterRemoval]);

  const maximizeWithActivation = useCallback((): void => {
    api.activateWindow(win.id);
    api.maximize(win.id);
  }, [api, win.id]);

  // GEN-UI-KEYBOARD-011 — complete an in-flight connect from the keyboard when the
  // window SECTION itself holds focus (Tabbed to a highlighted valid target) and
  // Enter is pressed. The connection ports still own Enter/Space when focus is on a
  // port (their handler stops propagation), so this only fires for the section
  // itself — mirroring the section's pointer-down confirm path.
  const onSectionKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLElement>): void => {
      if (e.target !== e.currentTarget) return;
      if (e.key === " " || e.code === "Space") {
        e.preventDefault();
        e.stopPropagation();
        api.toggleWindowSelection(win.id);
        return;
      }
      if (connState !== "valid") return;
      if (e.key !== "Enter") return;
      api.confirmConnect(win.id, {
        preventDefault: () => e.preventDefault(),
        stopPropagation: () => e.stopPropagation(),
      } as ReactPointerEvent<Element>);
    },
    [api, win.id, connState],
  );

  const subtitle = subText(win.type, win.cfg);
  // A small window has no room to show the subtitle; its accessible name still carries it.
  const sub = bodyMode === "full" ? subtitle : null;
  const windowTitle = localizedWindowInstanceTitle(t, win);
  const windowLabel = accessibleWindowLabel(windowTitle, subtitle, selected, t);
  const headerFocus = useHeaderFocusContinuity();
  const showHeaderZoom = headerShowsZoom(bodyMode === "full", zoom, win.w, ew);
  // Issue #1580 — bound per-window layout/style recalc (item 8: `contain`) so a
  // scene-zoom relayout or an intra-window reflow does not cascade across all N
  // windows, and skip layout/paint for windows panned off the viewport (item 10:
  // `content-visibility`). The exact `contain-intrinsic-size` from the rendered
  // window box prevents any placeholder jump when a window scrolls back into view.
  // content-visibility is limited to full-mode windows (mini/tiny are already
  // cheap) and skipped for the editor so an off-screen Monaco never mis-measures.
  // WebKit never gets it: there a freshly opened window can stay skipped although it is in view, an
  // empty frame whose content is neither painted nor told its size.
  const enableContentVisibility =
    bodyMode === "full" && win.type !== "editor" && !leavesSkippedContentBlank();
  const {
    overflow: bodyOverflow,
    width: viewWidth,
    height: viewHeight,
    zoom: viewZoom,
  } = windowBodyViewport(win, bodyMode, ew, eh, zoom);
  const bodyStyle = useMemo<CSSProperties>(
    () => windowBodyStyle(enableContentVisibility, ew, eh, bodyOverflow),
    [bodyOverflow, enableContentVisibility, ew, eh],
  );
  const sectionStyle = useMemo<CSSProperties>(
    () => ({
      left: 0,
      top: 0,
      width: win.w,
      height: win.h,
      zIndex: win.z,
      display: win.minimized === true ? "none" : undefined,
      transform: `translate3d(${String(win.x)}px, ${String(win.y)}px, 0)`,
    }),
    [win.x, win.y, win.w, win.h, win.z, win.minimized],
  );
  const contentZoomStyle = useMemo<CSSProperties>(
    () => ({
      width: compact ? contentWidth : viewWidth,
      height: viewHeight,
      minWidth: 0,
      minHeight: floor.h,
      maxWidth: contentMaxWidthForZoom(viewZoom),
      maxHeight: `calc(100% / ${String(viewZoom)})`,
      overflow: "clip",
      transform: `scale(${String(viewZoom)})`,
      transformOrigin: "0 0",
    }),
    [compact, contentWidth, viewWidth, viewHeight, viewZoom, floor.h],
  );
  // The selected-state ring is rendered by Workspace.tsx as a z-indexed overlay
  // on this window's stacking layer (see WorkspaceSelection.module.css
  // .selectionRing), not as extra chrome here. `data-selected` below remains
  // the source of truth for a11y and for that overlay to find this geometry.
  const windowClassName = `window ${selectionStyles.workspaceWindow} ${controlStyles.cmpViewportWindow}`;

  return (
    // GEN-UI-KEYBOARD-011 / WCAG 2.1.1 — this named window region is keyboard
    // reachable for selection toggling and connect-confirm parity. The connection
    // ports keep owning Enter/Space when a port itself is focused.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- WCAG 2.1.1 keyboard parity on the focusable window region
    <section
      className={windowClassName}
      // Audit C408 — a name turns the section into a named region, so AT users
      // can perceive window boundaries and jump between windows; C297 — the sub
      // (path/URL/title) disambiguates multiple windows of the same type.
      aria-label={windowLabel}
      aria-roledescription="window"
      data-top={booleanDataAttribute(top) ?? "false"}
      data-max={booleanDataAttribute(win.max) ?? "false"}
      data-conn={connState ?? undefined}
      data-selected={booleanDataAttribute(selected)}
      data-dragging={booleanDataAttribute(draggingWindow)}
      data-window-id={win.id}
      data-window-type={win.type}
      hidden={win.minimized === true}
      style={sectionStyle}
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- window regions are keyboard-reachable so Space can toggle multi-selection without a drag gesture
      tabIndex={0}
      onPointerDown={(e) => {
        if (connState === "valid") api.confirmConnect(win.id, e);
        if (connState === "valid") api.focus(win.id);
        else if (isPrimaryActivationPointer(e)) activateWindowForTarget(e.target);
        else api.focus(win.id);
      }}
      // GEN-UI-KEYBOARD-011 — Enter on a focused, highlighted valid target window
      // completes the connect (the section's keyboard counterpart to the pointer
      // confirm above); ports keep owning Enter/Space when a port is focused.
      onKeyDown={onSectionKeyDown}
      // Audit C061 / WCAG 2.4.11 — tabbing into a lower, overlapped window must
      // raise it, or the focused control (and its focus ring) stays fully hidden
      // behind the top window; Cmd/Alt+Arrows also only act on the topZ window.
      // The !top guard matters: makeFocus bumps z unconditionally, so without it
      // every Tab step inside the top window would trigger a state update.
      onFocusCapture={(event) => {
        if (!top && raisesOnKeyboardFocus()) {
          deferKeyboardWindowRaise(event.currentTarget, api, win.id);
        }
      }}
    >
      <div className="win-frame-clip" style={compact ? { overflow: "auto" } : undefined}>
        <div className="win-content-zoom" style={contentZoomStyle}>
          <WindowContentZoomProvider value={zoom}>
            {/* Header is a drag surface; keyboard equivalent is ⌘+Arrows handled by useKeyboardCtrls. */}
            {/* eslint-disable-next-line jsx-a11y/no-static-element-interactions */}
            <header
              ref={headerFocus.headerRef}
              className="win-head"
              data-window-header
              onFocus={headerFocus.onHeaderFocus}
              onBlur={headerFocus.onHeaderBlur}
              data-zoomed={zoom === 1 ? undefined : "true"}
              onPointerDown={onHeaderPointerDown}
              onDoubleClick={(e) => {
                if (!locked && shouldMaximizeFromHeaderDoubleClick(e)) api.maximize(win.id);
              }}
            >
              <span
                className="win-ico"
                style={{ color: def.accent === true ? "var(--accent)" : "var(--fg-muted)" }}
              >
                <Icon size={14} />
              </span>
              <span className="win-title" title={windowTitle}>
                {windowTitle}
              </span>
              {/* Audit C159 — the badge ellipsizes at 150px; title= keeps the full
              path/URL reachable for mouse users. */}
              {sub !== null ? (
                <span className="win-sub mono" title={sub}>
                  <span className="win-sub-text">{sub}</span>
                </span>
              ) : null}
              <span className="spacer" />
              {/* Audit C297 — every window carried word-identical control labels; with
              several windows open, screen-reader and voice-control users could not
              tell WHICH window a Close/Zoom/Connect control acts on (WCAG 2.4.6).
              the localized window title scopes each label; the visible chrome is unchanged. */}
              {showHeaderZoom ? (
                <div className="win-zoom">
                  <button
                    type="button"
                    className="win-zbtn ui-tip"
                    data-tip={t("window.tip.zoomOut")}
                    aria-label={t("window.zoomOut", { label: windowTitle })}
                    disabled={zoom <= CONTENT_MIN_ZOOM}
                    onPointerDown={(e) => e.stopPropagation()}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                    }}
                    onClick={() => setZoom(zoom - 0.1)}
                  >
                    <ZoomOutIcon size={13} />
                  </button>
                  <button
                    type="button"
                    className="win-zpct ui-tip"
                    data-tip={t("window.tip.zoomReset")}
                    aria-label={t("window.zoomReset", {
                      percent: Math.round(zoom * 100),
                      label: windowTitle,
                    })}
                    onPointerDown={(e) => e.stopPropagation()}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                    }}
                    onClick={() => api.update(win.id, { zoom: 1 })}
                  >
                    {Math.round(zoom * 100)}%
                  </button>
                  <button
                    type="button"
                    className="win-zbtn ui-tip"
                    data-tip={t("window.tip.zoomIn")}
                    aria-label={t("window.zoomIn", { label: windowTitle })}
                    disabled={zoom >= CONTENT_MAX_ZOOM}
                    onPointerDown={(e) => e.stopPropagation()}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                    }}
                    onClick={() => setZoom(zoom + 0.1)}
                  >
                    <ZoomInIcon size={13} />
                  </button>
                </div>
              ) : null}
              <fieldset
                className="win-traffic"
                style={WINDOW_TRAFFIC_GROUP_STYLE}
                aria-label={t("window.controls", { label: windowTitle })}
              >
                <button
                  type="button"
                  className="win-traffic-btn win-traffic-minimize ui-tip"
                  data-tip={t("window.tip.minimize")}
                  aria-label={t("window.minimize", { label: windowTitle })}
                  onPointerDown={(e) => e.stopPropagation()}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                  }}
                  onClick={minimizeWithFocusRestore}
                >
                  <MinimizeIcon size={17} />
                </button>
                <button
                  type="button"
                  className="win-traffic-btn win-traffic-maximize ui-tip"
                  disabled={locked}
                  data-tip={t(win.max ? "window.tip.restore" : "window.tip.fullscreen")}
                  aria-label={
                    win.max
                      ? t("window.restore", { label: windowTitle })
                      : t("window.fullscreen", { label: windowTitle })
                  }
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    // This traffic-button press bypasses activateWindowForTarget via
                    // stopPropagation(), so invalidate stale delayed raises at PRESS time. Click
                    // time is too late: a press-and-hold across the 180ms delay would let a pending
                    // text-entry raise fire mid-hold, covering this window and even retargeting the
                    // release. The click still owns the intentional activation + maximize/restore.
                    if (isPrimaryActivationPointer(e)) noteWindowInteraction();
                  }}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                  }}
                  onClick={maximizeWithActivation}
                >
                  {win.max ? <RestoreIcon size={17} /> : <MaximizeIcon size={17} />}
                </button>
                <button
                  type="button"
                  className="win-traffic-btn win-traffic-close ui-tip"
                  data-tip={t("window.tip.close")}
                  aria-label={t("window.close", { label: windowTitle })}
                  onPointerDown={(e) => e.stopPropagation()}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                  }}
                  onClick={closeWithFocusRestore}
                >
                  <CloseIcon size={17} />
                </button>
              </fieldset>
            </header>
            <div
              ref={bodyRef}
              className="win-body"
              data-window-body
              data-mode={bodyMode}
              style={bodyStyle}
            >
              {/* GEN-STAB-WINDOW-001 — a widget render throw degrades THIS body, not the canvas. */}
              <WindowBodyBoundary windowType={win.type}>
                {bodyMode === "tiny" ? (
                  <TooSmall win={win} t={t} layoutLocked={layoutLocked} api={api} />
                ) : (
                  body
                )}
              </WindowBodyBoundary>
            </div>
          </WindowContentZoomProvider>
        </div>
      </div>
      {resizeHandlesAllowed(win.max, layoutLocked)
        ? HANDLES.map((d: Handle) => (
            // GEN-UI-INTERACTION-007 — the resize handles are pointer-only affordances;
            // keyboard resize is the Alt+Arrow chord (useKeyboardCtrls). aria-hidden
            // formalizes that they expose no separate keyboard/AT operation.
            <div
              key={d}
              className={`wz wz-${d}`}
              aria-hidden="true"
              onPointerDown={startResize(d)}
            />
          ))
        : null}
      {!win.max && canStartConnection
        ? PORTS.map((d: Port) => (
            <button
              key={`p${d}`}
              type="button"
              className={`win-port wp-${d}`}
              title={t("window.connectPort.title")}
              aria-label={t("window.connectPort.aria", {
                title: windowTitle,
                edge: portEdgeLabel(d, t),
              })}
              onPointerDown={onPortPointerDown}
              onKeyDown={onPortKeyDown}
            />
          ))
        : null}
    </section>
  );
}

// Issue #1580 — memoized so a pan/zoom/drag frame that does not change THIS
// window's props skips re-rendering it (and its full content subtree). The props
// are all referentially stable now: `win` keeps identity for unchanged windows
// (makeUpdate returns the same object), `api` is useMemo'd, `wsRef` is a ref, and
// `top`/`connState`/`linkRevision` are primitives. Default shallow comparison is
// therefore sufficient and correct — `linkRevision` covers cross-window context.
export const WindowFrame = memo(WindowFrameImpl);

function autoGrowLayoutAllowed(
  locked: boolean,
  capable: boolean,
  maximized: boolean | undefined,
  mode: string,
): boolean {
  return !locked && capable && !maximized && mode === "full";
}
