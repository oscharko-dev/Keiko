"use client";

import { isLiveConnectorKind } from "@/app/local-knowledge/connector-drag";
import { isManagedTaskWorktreePath } from "../windows/managedTaskWorktreePath";
import { chatConnectedScopeIdentity } from "@oscharko-dev/keiko-contracts/bff-wire";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { canConnect, snapMap } from "../windows/connectionUtils";
import type { SnapZone } from "../windows/connectionUtils";
import { WINDOW_FRAME_BORDER_PX, WIN_TYPES, type WindowType } from "../windows/WindowsRegistry";
import { isWindowTypeOffered } from "../windows/interfaceOffer";
import type { AppWindow, Connection, ConnectingState, SnapPrev, View } from "../windows/types";
import { clampWorkspaceGroupOrigin } from "../windowRecovery";
import {
  activeEditorPane,
  createEditorLayoutStateV2,
  editorLayoutOpenFiles,
  editorLayoutReducer,
  serializeEditorLayoutStateV2,
} from "@oscharko-dev/keiko-contracts/runtime/editor-layout";
import {
  isRootRelativeFileIdentifier,
  resolveWorkspaceFileIdentifier,
} from "@oscharko-dev/keiko-contracts/runtime/editor-workspace-path";
import type {
  ConnectionOutcome,
  ChatBindingTarget,
  ChatUnbindTarget,
  FilesWindowContext,
  FilesScopeBindReply,
  OpenEditorFileResult,
  ToolToggleOutcome,
  ViewportWorld,
  WorkspaceApi,
  WorkspaceLinkedGitChangeComparison,
} from "./useWorkspace.types";
import type {
  CapsuleSetId,
  KnowledgeCapsuleId,
  QualityIntelligenceFigmaSnapshotSource,
  QualityIntelligenceImageSource,
  WorkspaceUiSelectionState,
} from "@oscharko-dev/keiko-contracts";
import type {
  ChatConnectedScope,
  ChatGitChangeScope,
  ChatConnectorSelection,
  ChatLocalKnowledgeScope,
} from "@/lib/types";
import {
  EDITOR_SIDEBAR_DEFAULT_WIDTH,
  EDITOR_SIDEBAR_MIN_WIDTH,
  EDITOR_SIDEBAR_PERSISTED_MAX_WIDTH,
} from "../editorSidebarSizing";
import { DEFAULT_PARALLEL_SESSION_LIMIT } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { connectedScopeFingerprint, isConnectedScopeFingerprint } from "./workspaceScopeIdentity";
import {
  allocatedCodingWindow,
  lowestFreeWorkbenchSlot,
  opensNewWorkbench,
} from "./codingWorkbenchSlots";

function addPosition(
  vp: ViewportWorld,
  tW: number,
  tH: number,
  index: number,
  base: number,
): { x: number; y: number } {
  const x = vp.x + Math.max(16, Math.min(base + index * 26, vp.w - tW - 16));
  const y = vp.y + Math.max(16, Math.min(base + index * 26, vp.h - tH - 16));
  return { x, y };
}

function nextWindowId(type: WindowType, wins: readonly AppWindow[], sequence: number): string {
  const base =
    type === "chat"
      ? `${type}-${Date.now().toString(36)}-${sequence.toString(36)}`
      : `${type}-${Date.now().toString(36)}`;
  if (!wins.some((window) => window.id === base)) return base;
  let suffix = 1;
  while (wins.some((window) => window.id === `${base}-${suffix.toString(36)}`)) suffix += 1;
  return `${base}-${suffix.toString(36)}`;
}

function initialWindowCfg(type: WindowType, cfg: AppWindow["cfg"] | undefined): AppWindow["cfg"] {
  const initial = cfg ?? {};
  if (type !== "chat" || typeof initial["memoryEnabled"] === "boolean") return initial;
  return { ...initial, memoryEnabled: false };
}

interface MutateArgs {
  readonly onWindowLimitReached?: ((limit: number) => void) | undefined;
  readonly onWindowTypeLimitReached?:
    ((type: WindowType, limit: number, cfg?: AppWindow["cfg"]) => void) | undefined;
  /** The live parallel-session limit (`/api/health`, default 5). */
  readonly parallelSessionLimit?: (() => number) | undefined;
  /**
   * Windows the canvas may still hold: the persisted-layout cap less the parked Chats the same
   * layout carries (`workspaceWindowCapacity`, workspaceParking.ts). Required, so no way of opening
   * a window can admit it against the bare cap and push a parked Chat off the saved layout.
   */
  readonly windowCapacity: () => number;
  readonly setWins: Dispatch<SetStateAction<AppWindow[] | null>>;
  readonly zc: RefObject<number>;
  readonly worldVP: () => ViewportWorld | null;
  readonly winsRef?: RefObject<AppWindow[]>;
}

type Mutations = Pick<
  WorkspaceApi,
  | "update"
  | "focus"
  | "close"
  | "minimize"
  | "restore"
  | "maximize"
  | "add"
  | "openEditorFile"
  | "toggleTool"
  | "setToolOpen"
> &
  Required<Pick<WorkspaceApi, "updateCfgIf">>;

// `/\/+$/u` looks harmless (one quantified atom anchored at `$`) but on a string that does NOT
// end in "/" the engine still retries the greedy run from every start position before giving up
// (super-linear backtracking, S8786) — a plain index scan from the end can't backtrack at all and
// produces the identical "strip every trailing slash" result.
function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") {
    end -= 1;
  }
  return value.slice(0, end);
}

function normalizeEditorOpenRoot(root: string): string {
  return stripTrailingSlashes(root.trim().replaceAll("\\", "/"));
}

// Root-relative file-identifier contract (Issue #1374): coerce a repository reference / persisted
// cfg path into the root-relative identifier the BFF requires, keeping it UNDER `root`. Chat
// repository references use a leading-slash "from the repo root" convention (e.g.
// "/packages/x/y.ts" means "packages/x/y.ts" under the selected root) and are root-relative by
// construction, so an absolute-looking candidate that does not live under `root` has its leading
// slash stripped and is re-validated rather than reinterpreted as a different machine root. A path
// that re-includes the root is reduced to the bare remainder. Anything still not a contained file
// collapses to "" and is dropped by the callers, so a non-root-relative path can never be persisted
// into the editor window cfg or sent to the BFF.
function toRootRelativeOpenPath(root: string, value: unknown): string {
  if (typeof value !== "string") return "";
  const resolution = resolveWorkspaceFileIdentifier(root, value);
  if (resolution.kind === "relative") return resolution.path;
  if (resolution.kind === "outside-root") {
    const coerced = resolution.candidate.replace(/^\/+/u, "");
    return isRootRelativeFileIdentifier(coerced) ? coerced : "";
  }
  return "";
}

function editorCfgString(cfg: AppWindow["cfg"], key: string): string | undefined {
  const value = cfg[key];
  return typeof value === "string" ? value : undefined;
}

function mergeEditorCfgOpenFiles(
  cfg: AppWindow["cfg"],
  root: string,
  file: string,
): readonly string[] {
  const out: string[] = [];
  const add = (value: unknown): void => {
    const normalized = toRootRelativeOpenPath(root, value);
    if (normalized.length === 0 || out.includes(normalized)) return;
    out.push(normalized);
  };
  if (Array.isArray(cfg["openFiles"])) {
    for (const value of cfg["openFiles"]) add(value);
  }
  add(cfg["file"]);
  add(file);
  return out;
}

function editorOpenLayoutPatch(
  cfg: AppWindow["cfg"],
  root: string,
  file: string,
): Pick<AppWindow["cfg"], "file" | "openFiles" | "layoutJson"> {
  const currentFile = toRootRelativeOpenPath(root, editorCfgString(cfg, "file") ?? "");
  const layout = createEditorLayoutStateV2({
    root,
    file: currentFile,
    openFiles: mergeEditorCfgOpenFiles(cfg, root, file),
    layoutJson: editorCfgString(cfg, "layoutJson"),
    defaultSidebarWidth: EDITOR_SIDEBAR_DEFAULT_WIDTH,
    minSidebarWidth: EDITOR_SIDEBAR_MIN_WIDTH,
    maxSidebarWidth: EDITOR_SIDEBAR_PERSISTED_MAX_WIDTH,
  });
  const opened = editorLayoutReducer(layout, {
    type: "open-file",
    paneId: activeEditorPane(layout).id,
    file,
  });
  return {
    file,
    openFiles: editorLayoutOpenFiles(opened),
    layoutJson: serializeEditorLayoutStateV2(opened),
  };
}

function revealCfg(
  lineStart: number | undefined,
  lineEnd: number | undefined,
): Record<string, string | number | undefined> {
  if (lineStart === undefined)
    return { revealLineStart: undefined, revealLineEnd: undefined, revealRequestId: undefined };
  const safeStart = Math.max(1, Math.floor(lineStart));
  const safeEnd = Math.max(safeStart, Math.floor(lineEnd ?? safeStart));
  return {
    revealLineStart: safeStart,
    revealLineEnd: safeEnd,
    revealRequestId: `${Date.now().toString(36)}:${safeStart.toString()}:${safeEnd.toString()}`,
  };
}

function sameWorkspaceValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((value, index) => sameWorkspaceValue(value, right[index]));
  }
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") {
    return false;
  }
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) =>
    sameWorkspaceValue(
      (left as Readonly<Record<string, unknown>>)[key],
      (right as Readonly<Record<string, unknown>>)[key],
    ),
  );
}

function makeUpdate(
  setWins: MutateArgs["setWins"],
): (
  id: string,
  patch: Partial<AppWindow> | ((current: AppWindow) => Partial<AppWindow> | undefined),
) => void {
  return (id, patch) =>
    setWins((ws) => {
      if (ws === null) return ws;
      let changed = false;
      const next = ws.map((w) => {
        if (w.id !== id) return w;
        const update = typeof patch === "function" ? patch(w) : patch;
        if (update === undefined) return w;
        for (const [key, value] of Object.entries(update)) {
          if (!sameWorkspaceValue(w[key as keyof AppWindow], value)) {
            changed = true;
            return { ...w, ...update };
          }
        }
        return w;
      });
      return changed ? next : ws;
    });
}

function makeFocus(setWins: MutateArgs["setWins"], zc: MutateArgs["zc"]): WorkspaceApi["focus"] {
  return (id) =>
    setWins((ws) => {
      if (ws === null) return ws;
      const target = ws.find((w) => w.id === id);
      if (target === undefined) return ws;
      const maxZ = ws.reduce((best, w) => Math.max(best, w.z), Number.NEGATIVE_INFINITY);
      if (target.minimized !== true && target.z >= maxZ) return ws;
      zc.current = Math.max(zc.current + 1, maxZ + 1);
      return ws.map((w) => (w.id === id ? { ...w, z: zc.current } : w));
    });
}

function makeClose(setWins: MutateArgs["setWins"]): WorkspaceApi["close"] {
  return (id) =>
    setWins((ws) => (!ws?.some((w) => w.id === id) ? ws : ws.filter((w) => w.id !== id)));
}

function makeMinimize(setWins: MutateArgs["setWins"]): WorkspaceApi["minimize"] {
  return (id) =>
    setWins((ws) => {
      if (ws === null) return ws;
      let changed = false;
      const next = ws.map((w) => {
        if (w.id !== id || w.minimized === true) return w;
        changed = true;
        return { ...w, minimized: true };
      });
      return changed ? next : ws;
    });
}

function makeRestore({ setWins, zc, worldVP }: MutateArgs): WorkspaceApi["restore"] {
  return (id) =>
    setWins((ws) => {
      if (ws === null) return ws;
      const target = ws.find((w) => w.id === id);
      if (target === undefined) return ws;
      const maxZ = ws.reduce((best, w) => Math.max(best, w.z), Number.NEGATIVE_INFINITY);
      if (target.minimized !== true && target.z >= maxZ) return ws;
      zc.current = Math.max(zc.current + 1, maxZ + 1);
      const viewport = target.max ? worldVP() : null;
      const restored = { ...target, ...viewport, minimized: false, z: zc.current };
      return ws.map((w) => (w.id === id ? restored : w));
    });
}

function fitInitialWindowSize(
  size: { readonly w: number; readonly h: number; readonly min: { w: number; h: number } },
  vp: ViewportWorld,
): { readonly w: number; readonly h: number } {
  const fitted = {
    w: Math.max(size.min.w, Math.min(size.w, vp.w - 32)),
    h: Math.max(size.min.h, Math.min(size.h, vp.h - 32)),
  };
  if (fitted.w !== size.w || fitted.h !== size.h) {
    reportClientDiagnostic("Workspace window fitted to available space.", {
      composerActivity: "workspace-viewport-fitted",
    });
  }
  return fitted;
}

function fallbackRestoreGeometry(type: WindowType, vp: ViewportWorld): SnapPrev {
  const { w, h } = fitInitialWindowSize(WIN_TYPES[type], vp);
  return {
    x: vp.x + Math.max(16, Math.round((vp.w - w) / 2)),
    y: vp.y + Math.max(16, Math.round((vp.h - h) / 2)),
    w,
    h,
  };
}

function maximizedGeometry(
  window: SnapPrev,
  viewport: ViewportWorld,
): SnapPrev & { readonly max: true; readonly prev: SnapPrev } {
  const { x, y, w, h } = window;
  return { ...viewport, max: true, prev: { x, y, w, h } };
}

function makeMaximize(args: MutateArgs): WorkspaceApi["maximize"] {
  const { setWins, zc, worldVP } = args;
  return (id) =>
    setWins((ws) => {
      if (ws === null) return ws;
      const vp = worldVP();
      if (vp === null) return ws;
      return ws.map((w) => {
        if (w.id !== id) return w;
        if (w.max) {
          const restore = w.prev ?? fallbackRestoreGeometry(w.type, vp);
          const rest = stripPrev(w);
          const restored: AppWindow = {
            ...rest,
            x: restore.x,
            y: restore.y,
            w: restore.w,
            h: restore.h,
            max: false,
            z: ++zc.current,
          };
          return restored;
        }
        return {
          ...w,
          ...maximizedGeometry(w, vp),
          z: ++zc.current,
        };
      });
    });
}

interface NewWindowAllocationArgs extends Pick<
  MutateArgs,
  "parallelSessionLimit" | "windowCapacity"
> {
  readonly cfg: AppWindow["cfg"] | undefined;
  readonly defaultH: number;
  readonly defaultMinH: number;
  readonly defaultMinW: number;
  readonly defaultW: number;
  readonly list: readonly AppWindow[];
  readonly type: WindowType;
  readonly vp: ViewportWorld;
  readonly zc: RefObject<number>;
}

function parallelSessionLimitOf(args: Pick<MutateArgs, "parallelSessionLimit">): number {
  return args.parallelSessionLimit?.() ?? DEFAULT_PARALLEL_SESSION_LIMIT;
}

/**
 * How many windows the canvas can hold right now: the layout's capacity less the parked Chats,
 * which keep their places in it (see MutateArgs). The window-limit notice names this number, so
 * it matches the open windows the person sees.
 */
function openWindowCapacity(args: Pick<MutateArgs, "windowCapacity">): number {
  return args.windowCapacity();
}

/** Whether the canvas is full: every open window plus every parked Chat counts (see MutateArgs). */
function canvasFull(
  args: Pick<MutateArgs, "windowCapacity">,
  openWindows: readonly AppWindow[],
): boolean {
  return openWindows.length >= openWindowCapacity(args);
}

/**
 * `limit` when `type` counts against the parallel-session limit (`WindowTypeDef.parallelLimited`)
 * and `list` already holds that many windows of it, otherwise `null`. A window that would only be
 * focused never reaches this check.
 */
export function reachedWindowTypeLimit(
  list: readonly AppWindow[],
  type: WindowType,
  limit: number,
): number | null {
  if (WIN_TYPES[type].parallelLimited !== true) return null;
  return list.filter((window) => window.type === type).length >= limit ? limit : null;
}

type WindowAllocation =
  | { readonly id: string; readonly windows: readonly AppWindow[] }
  | {
      readonly id: null;
      readonly windows: readonly AppWindow[];
      readonly refusal: "workspace-limit" | "type-limit";
    };

// A Coding Workbench takes the lowest free server slot. The type limit above leaves one free, and
// should none be free all the same, the Workbench is refused rather than given a held slot.
function allocatedIdentity(args: NewWindowAllocationArgs): {
  readonly id: string;
  readonly cfg: AppWindow["cfg"];
} | null {
  if (args.type === "coding") {
    const slot = lowestFreeWorkbenchSlot(args.list, parallelSessionLimitOf(args));
    return slot === null ? null : allocatedCodingWindow(slot, args.cfg);
  }
  const id =
    WIN_TYPES[args.type].singleton === true
      ? args.type
      : nextWindowId(args.type, args.list, args.zc.current + 1);
  return { id, cfg: initialWindowCfg(args.type, args.cfg) };
}

function allocateNewWindow(args: NewWindowAllocationArgs): WindowAllocation {
  // Keep live UI state inside the same trust boundary enforced by local persistence and the BFF.
  // Existing singleton/per-identity windows are focused before this allocation is attempted.
  if (canvasFull(args, args.list)) {
    return { id: null, windows: args.list, refusal: "workspace-limit" };
  }
  if (reachedWindowTypeLimit(args.list, args.type, parallelSessionLimitOf(args)) !== null) {
    return { id: null, windows: args.list, refusal: "type-limit" };
  }
  const { w, h } = fitInitialWindowSize(
    {
      w: args.defaultW,
      h: args.defaultH,
      min: { w: args.defaultMinW, h: args.defaultMinH },
    },
    args.vp,
  );
  const { x, y } = addPosition(args.vp, w, h, args.list.length, 40);
  const identity = allocatedIdentity(args);
  if (identity === null) return { id: null, windows: args.list, refusal: "type-limit" };
  const { id, cfg } = identity;
  const bounds = { x, y, w, h };
  // The full Workbench can use a compact canvas even below its floating resize minimum.
  const compact = WIN_TYPES.coding.tiny;
  const firstWorkbench =
    args.type === "coding" &&
    args.vp.w - WINDOW_FRAME_BORDER_PX >= compact.w &&
    args.vp.h - WINDOW_FRAME_BORDER_PX >= compact.h &&
    !args.list.some(({ type }) => type === "coding");
  const geometry = firstWorkbench ? maximizedGeometry(bounds, args.vp) : { ...bounds, max: false };
  const window: AppWindow = {
    id,
    type: args.type,
    ...geometry,
    z: ++args.zc.current,
    cfg,
    zoom: 1,
  };
  return {
    id,
    windows: [...args.list, window],
  };
}

/**
 * A singleton type's open window brought to the front with the incoming cfg merged, or `undefined`
 * when none is open or the request asks for a further Coding Workbench.
 */
function focusedSingleton(
  list: readonly AppWindow[],
  type: WindowType,
  cfg: AppWindow["cfg"] | undefined,
  zc: RefObject<number>,
): { readonly id: string; readonly windows: AppWindow[] } | undefined {
  if (opensNewWorkbench(type, cfg)) return undefined;
  const existing = topmostWindowOfType(list, type);
  if (existing === undefined) return undefined;
  const windows = list.map((w) =>
    w.id === existing.id
      ? {
          ...w,
          cfg: cfg === undefined ? w.cfg : { ...w.cfg, ...cfg },
          minimized: false,
          z: ++zc.current,
        }
      : w,
  );
  return { id: existing.id, windows };
}

/** The open window of `type` the person used last: with several Workbenches, the one in front. */
export function topmostWindowOfType(
  list: readonly AppWindow[],
  type: WindowType,
): AppWindow | undefined {
  let topmost: AppWindow | undefined;
  for (const window of list) {
    if (window.type === type && (topmost === undefined || window.z > topmost.z)) topmost = window;
  }
  return topmost;
}

function reusesExistingWindow(
  list: readonly AppWindow[],
  type: WindowType,
  cfg: AppWindow["cfg"] | undefined,
): boolean {
  if (opensNewWorkbench(type, cfg)) return false;
  if (WIN_TYPES[type].singleton === true) return list.some((window) => window.type === type);
  let identityKey: "chatId" | "runId" | undefined;
  if (type === "qiRun") identityKey = "runId";
  if (type === "chat") identityKey = "chatId";
  if (identityKey === undefined) return false;
  const identity = cfg?.[identityKey];
  return (
    typeof identity === "string" &&
    identity.length > 0 &&
    list.some((window) => window.type === type && window.cfg[identityKey] === identity)
  );
}

function newWindowGeometry(
  type: WindowType,
  cfg: AppWindow["cfg"] | undefined,
): {
  readonly defaultH: number;
  readonly defaultMinH: number;
  readonly defaultMinW: number;
  readonly defaultW: number;
} {
  const typeDefinition = WIN_TYPES[type];
  const isFigmaView =
    type === "figma" &&
    typeof cfg?.["selectedScreenIdsJson"] === "string" &&
    cfg["selectedScreenIdsJson"].length > 0;
  const figmaView = WIN_TYPES.figmaView;
  return {
    defaultW: isFigmaView ? figmaView.w : typeDefinition.w,
    defaultH: isFigmaView ? figmaView.h : typeDefinition.h,
    defaultMinW: isFigmaView
      ? Math.max(typeDefinition.min.w, figmaView.min.w)
      : typeDefinition.min.w,
    defaultMinH: isFigmaView
      ? Math.max(typeDefinition.min.h, figmaView.min.h)
      : typeDefinition.min.h,
  };
}

/**
 * Whether opening `type` would create a window past the workspace-wide or the per-type limit; the
 * refusal is reported once here. A window that would only be focused is never refused.
 */
function refusesNewWindow(
  args: MutateArgs,
  currentWins: readonly AppWindow[],
  type: WindowType,
  cfg: AppWindow["cfg"] | undefined,
): boolean {
  if (reusesExistingWindow(currentWins, type, cfg)) return false;
  if (canvasFull(args, currentWins)) {
    if (args.worldVP() !== null) args.onWindowLimitReached?.(openWindowCapacity(args));
    return true;
  }
  const typeLimit = reachedWindowTypeLimit(currentWins, type, parallelSessionLimitOf(args));
  if (typeLimit === null) return false;
  if (args.worldVP() !== null) args.onWindowTypeLimitReached?.(type, typeLimit, cfg);
  return true;
}

function reportRefusal(
  args: MutateArgs,
  type: WindowType,
  cfg: AppWindow["cfg"] | undefined,
  refusal: "workspace-limit" | "type-limit" | undefined,
): void {
  if (refusal === "workspace-limit") args.onWindowLimitReached?.(openWindowCapacity(args));
  if (refusal === "type-limit") {
    args.onWindowTypeLimitReached?.(type, parallelSessionLimitOf(args), cfg);
  }
}

function makeAdd(args: MutateArgs): WorkspaceApi["add"] {
  const { setWins, zc, worldVP } = args;
  return (type, cfg) => {
    const t = WIN_TYPES[type];
    const currentWins = args.winsRef?.current;
    if (currentWins !== undefined && refusesNewWindow(args, currentWins, type, cfg)) return null;
    // GEN-DUP-NEAR-007 — source the scoped Figma-view card geometry from its registry entry
    // (WIN_TYPES.figmaView) instead of duplicating the literals here. The Math.max clamp against
    // the figma-manager type's minimums (`t`) is preserved, so the effective defaults are
    // unchanged (fv.min.w=300 → Math.max(320,300)=320; fv.min.h=260 → Math.max(360,260)=360).
    const { defaultW, defaultH, defaultMinW, defaultMinH } = newWindowGeometry(type, cfg);
    let createdId: string | null = null;
    let refusal: "workspace-limit" | "type-limit" | undefined;
    setWins((ws) => {
      const vp = worldVP();
      if (vp === null) return ws;
      const list = ws ?? [];
      const focused = t.singleton === true ? focusedSingleton(list, type, cfg, zc) : undefined;
      if (focused !== undefined) {
        createdId = focused.id;
        return focused.windows;
      }
      // Epic #270 — QI run cards are identified by runId: opening a run that already has a card
      // focuses it instead of stacking a duplicate (the per-run "n+1" model is per-run, not per-click).
      // Merge the incoming cfg while focusing so a restored card can receive fresh connected-source
      // handles when the user reopens it from the connected QI hub (Issue #744 drift re-check).
      const dedupeRunId = type === "qiRun" ? cfg?.["runId"] : undefined;
      if (typeof dedupeRunId === "string" && dedupeRunId.length > 0) {
        const existing = list.find((w) => w.type === "qiRun" && w.cfg["runId"] === dedupeRunId);
        if (existing !== undefined) {
          createdId = existing.id;
          return list.map((w) =>
            w.id === existing.id
              ? {
                  ...w,
                  cfg: cfg === undefined ? w.cfg : { ...w.cfg, ...cfg },
                  minimized: false,
                  z: ++zc.current,
                }
              : w,
          );
        }
      }
      const dedupeChatId = type === "chat" ? cfg?.["chatId"] : undefined;
      if (typeof dedupeChatId === "string" && dedupeChatId.length > 0) {
        const existing = list.find((w) => w.type === "chat" && w.cfg["chatId"] === dedupeChatId);
        if (existing !== undefined) {
          createdId = existing.id;
          return list.map((w) =>
            w.id === existing.id ? { ...w, minimized: false, z: ++zc.current } : w,
          );
        }
      }
      const allocation = allocateNewWindow({
        parallelSessionLimit: args.parallelSessionLimit,
        windowCapacity: args.windowCapacity,
        cfg,
        defaultH,
        defaultMinH,
        defaultMinW,
        defaultW,
        list,
        type,
        vp,
        zc,
      });
      createdId = allocation.id;
      refusal = allocation.id === null ? allocation.refusal : undefined;
      return [...allocation.windows];
    });
    reportRefusal(args, type, cfg, refusal);
    return createdId;
  };
}

function makeOpenEditorFile(args: MutateArgs): WorkspaceApi["openEditorFile"] {
  const { setWins, zc, worldVP, winsRef } = args;
  return ({ root, path, lineStart, lineEnd, rootBinding, expectedContentHash }) => {
    // Root-relative file-identifier contract (Issue #1374): a chat repository reference is opened
    // UNDER the selected root (it is root-relative by construction), so the root is kept and the
    // path is coerced to a contained root-relative identifier rather than deriving a new root.
    const normalizedRoot = normalizeEditorOpenRoot(root);
    if (normalizedRoot.length === 0) {
      return {
        ok: false,
        message: "Select a repository source before opening file references.",
        reason: "no-source",
      };
    }
    const normalizedPath = toRootRelativeOpenPath(normalizedRoot, path);
    if (normalizedPath.length === 0) {
      return {
        ok: false,
        message: "This repository reference is not a valid file path.",
        reason: "invalid-path",
      };
    }
    const vp = worldVP();
    if (vp === null) {
      return {
        ok: false,
        message: "Unable to open editor because the workspace viewport is not ready.",
        reason: "not-ready",
      };
    }
    const reveal = { ...revealCfg(lineStart, lineEnd), revealContentHash: expectedContentHash };
    const currentWins = winsRef?.current ?? [];
    const pinsRepository = rootBinding !== null && !isManagedTaskWorktreePath(normalizedRoot);
    const explicitBinding = rootBinding !== undefined;
    const existing = currentWins.find((w) => {
      if (w.type !== "editor") return false;
      const existingRoot = typeof w.cfg["root"] === "string" ? w.cfg["root"] : "";
      const existingPinsRepository = w.cfg["rootBinding"] === "coding-repository";
      return (
        normalizeEditorOpenRoot(existingRoot) === normalizedRoot &&
        (!explicitBinding || existingPinsRepository === pinsRepository)
      );
    });
    if (existing !== undefined) {
      const targetId = existing.id;
      const result: OpenEditorFileResult = { ok: true, windowId: targetId };
      setWins((ws) => {
        if (ws === null) return ws;
        return ws.map((w) => {
          if (w.id !== targetId) return w;
          const layoutPatch = editorOpenLayoutPatch(w.cfg, normalizedRoot, normalizedPath);
          return {
            ...w,
            minimized: false,
            z: ++zc.current,
            cfg: {
              ...w.cfg,
              root: normalizedRoot,
              ...(!explicitBinding && pinsRepository ? { rootBinding: "coding-repository" } : {}),
              ...layoutPatch,
              ...reveal,
            },
          };
        });
      });
      return result;
    }
    if (canvasFull(args, currentWins)) {
      args.onWindowLimitReached?.(openWindowCapacity(args));
      return {
        ok: false,
        message: "Unable to open editor because the workspace window limit is reached.",
        reason: "window-limit",
      };
    }
    const t = WIN_TYPES.editor;
    const { w, h } = fitInitialWindowSize(t, vp);
    const { x, y } = addPosition(vp, w, h, currentWins.length, 40);
    const id = `editor-${Date.now().toString(36)}`;
    const result: OpenEditorFileResult = { ok: true, windowId: id };
    setWins((ws) => {
      const list = ws ?? [];
      const window: AppWindow = {
        id,
        type: "editor",
        x,
        y,
        w,
        h,
        z: ++zc.current,
        cfg: {
          root: normalizedRoot,
          ...(pinsRepository ? { rootBinding: "coding-repository" } : {}),
          file: normalizedPath,
          openFiles: [normalizedPath],
          layoutJson: serializeEditorLayoutStateV2(
            createEditorLayoutStateV2({
              root: normalizedRoot,
              file: normalizedPath,
              openFiles: [normalizedPath],
              defaultSidebarWidth: EDITOR_SIDEBAR_DEFAULT_WIDTH,
              minSidebarWidth: EDITOR_SIDEBAR_MIN_WIDTH,
              maxSidebarWidth: EDITOR_SIDEBAR_PERSISTED_MAX_WIDTH,
            }),
          ),
          ...reveal,
        },
        max: false,
        zoom: 1,
      };
      return [...list, window];
    });
    return result;
  };
}

function nextWorkspaceZ(list: readonly AppWindow[], zc: MutateArgs["zc"]): number {
  const maxZ = list.reduce((best, window) => Math.max(best, window.z), zc.current);
  zc.current = maxZ + 1;
  return zc.current;
}

/** A visible window is frontmost when no other visible window sits above it (a z tie is not frontmost). */
function isFrontmostWindow(list: readonly AppWindow[], target: AppWindow): boolean {
  if (target.minimized === true) return false;
  return list.every((w) => w.minimized === true || w.id === target.id || w.z < target.z);
}

/**
 * The single rule for a launcher click on a tool type, read by the mutation and by the undo
 * recording so both see the same answer from the same list: no window opens one, a minimized one
 * restores, one behind another raises, and only the frontmost one minimizes.
 */
export function classifyToolToggle(
  list: readonly AppWindow[] | null,
  type: WindowType,
): ToolToggleOutcome {
  const existing = list?.find((w) => w.type === type);
  if (existing === undefined) return "open";
  if (existing.minimized === true) return "restore";
  return isFrontmostWindow(list ?? [], existing) ? "minimize" : "raise";
}

type ToolMode = "toggle" | "open" | "close";

/**
 * Applies a launcher click (`toggle`) or an explicit target state (`open` / `close`, used by undo
 * and redo) to an existing tool window. Closing minimizes: the window and any unsent input in it
 * survive, and `shellPanelIsOpen` already counts a minimized window as closed.
 */
function applyToolMode(
  list: AppWindow[],
  existing: AppWindow,
  zc: MutateArgs["zc"],
  mode: ToolMode,
): AppWindow[] {
  const outcome = classifyToolToggle(list, existing.type);
  const minimize =
    mode === "close" ? existing.minimized !== true : mode === "toggle" && outcome === "minimize";
  if (minimize) return list.map((w) => (w.id === existing.id ? { ...w, minimized: true } : w));
  if (mode === "close" || (mode === "open" && outcome === "minimize")) return list;
  const nextZ = nextWorkspaceZ(list, zc);
  return list.map((w) => (w.id === existing.id ? { ...w, minimized: false, z: nextZ } : w));
}

function wouldExceedWindowLimit(
  args: Pick<MutateArgs, "windowCapacity">,
  currentWins: readonly AppWindow[] | undefined,
  type: WindowType,
): boolean {
  return (
    currentWins !== undefined &&
    canvasFull(args, currentWins) &&
    !currentWins.some((window) => window.type === type)
  );
}

function makeToolMutation(args: MutateArgs, mode: ToolMode): WorkspaceApi["toggleTool"] {
  const { setWins, zc, worldVP } = args;
  return (type) => {
    const t = WIN_TYPES[type];
    const currentWins = args.winsRef?.current;
    // A workspace that is not measured applies nothing, so the click is blocked. Without the latest
    // list the outcome is read from what the update actually did, so the answer and the applied
    // state always agree.
    const unmeasured = worldVP() === null;
    let outcome: ToolToggleOutcome =
      unmeasured || currentWins === undefined ? "blocked" : classifyToolToggle(currentWins, type);
    if (mode !== "close" && wouldExceedWindowLimit(args, currentWins, type)) {
      if (!unmeasured) args.onWindowLimitReached?.(openWindowCapacity(args));
      return "blocked";
    }
    let windowLimitReached = false;
    setWins((ws) => {
      const vp = worldVP();
      if (vp === null) return ws;
      const list = ws ?? [];
      const existing = list.find((w) => w.type === type);
      if (existing !== undefined) {
        if (currentWins === undefined) outcome = classifyToolToggle(list, type);
        return applyToolMode(list, existing, zc, mode);
      }
      if (mode === "close") return list;
      if (canvasFull(args, list)) {
        windowLimitReached = true;
        return list;
      }
      const { w, h } = fitInitialWindowSize(t, vp);
      const { x, y } = addPosition(vp, w, h, list.length, 28);
      const geometry = { x, y, w, h };
      const window = {
        id: type,
        type,
        ...geometry,
        z: nextWorkspaceZ(list, zc),
        cfg: {},
        max: false,
        zoom: 1,
      };
      if (currentWins === undefined) outcome = "open";
      return [...list, window];
    });
    if (windowLimitReached) args.onWindowLimitReached?.(openWindowCapacity(args));
    return outcome;
  };
}

// A type the interface does not offer opens through no workspace path (interfaceOffer.ts, #4846):
// every caller of `add`, `toggleTool` and `setToolOpen` reaches its window through these two gates.
function offeredAdd(add: WorkspaceApi["add"]): WorkspaceApi["add"] {
  return (type, cfg) => (isWindowTypeOffered(type) ? add(type, cfg) : null);
}

function offeredToolMutation(toggle: WorkspaceApi["toggleTool"]): WorkspaceApi["toggleTool"] {
  return (type) => (isWindowTypeOffered(type) ? toggle(type) : "blocked");
}

export function makeMutations(args: MutateArgs): Mutations {
  const update = makeUpdate(args.setWins);
  return {
    update,
    updateCfgIf: (id, patch, accepts): void =>
      update(id, (current) =>
        accepts?.(current.cfg) === false ? undefined : { cfg: { ...current.cfg, ...patch } },
      ),
    focus: makeFocus(args.setWins, args.zc),
    close: makeClose(args.setWins),
    minimize: makeMinimize(args.setWins),
    restore: makeRestore(args),
    maximize: makeMaximize(args),
    add: offeredAdd(makeAdd(args)),
    openEditorFile: makeOpenEditorFile(args),
    toggleTool: offeredToolMutation(makeToolMutation(args, "toggle")),
    setToolOpen: (type, open): void => {
      offeredToolMutation(makeToolMutation(args, open ? "open" : "close"))(type);
    },
  };
}

export function isWorkspaceWindowSelectable(win: AppWindow): boolean {
  return win.minimized !== true;
}

function selectableWindowIds(wins: readonly AppWindow[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const win of wins) {
    if (isWorkspaceWindowSelectable(win)) ids.add(win.id);
  }
  return ids;
}

export function normalizeWorkspaceSelection(
  wins: readonly AppWindow[],
  selection: WorkspaceUiSelectionState,
): WorkspaceUiSelectionState {
  const selectableIds = selectableWindowIds(wins);
  const selectedWindowIds: string[] = [];
  for (const id of selection.selectedWindowIds) {
    if (selectableIds.has(id) && !selectedWindowIds.includes(id)) selectedWindowIds.push(id);
  }
  const focusedWindowId =
    selection.focusedWindowId !== null && selectableIds.has(selection.focusedWindowId)
      ? selection.focusedWindowId
      : null;
  if (
    focusedWindowId === selection.focusedWindowId &&
    selectedWindowIds.length === selection.selectedWindowIds.length &&
    selectedWindowIds.every((id, index) => id === selection.selectedWindowIds[index])
  ) {
    return selection;
  }
  return { focusedWindowId, selectedWindowIds };
}

export function replaceWorkspaceSelection(
  wins: readonly AppWindow[],
  windowIds: readonly string[],
): WorkspaceUiSelectionState {
  return normalizeWorkspaceSelection(wins, {
    focusedWindowId: windowIds.at(-1) ?? null,
    selectedWindowIds: windowIds,
  });
}

export function toggleWorkspaceSelection(
  wins: readonly AppWindow[],
  selection: WorkspaceUiSelectionState,
  windowId: string,
): WorkspaceUiSelectionState {
  const selectableIds = selectableWindowIds(wins);
  if (!selectableIds.has(windowId)) return normalizeWorkspaceSelection(wins, selection);
  const selected = selection.selectedWindowIds.includes(windowId)
    ? selection.selectedWindowIds.filter((id) => id !== windowId)
    : [...selection.selectedWindowIds, windowId];
  return normalizeWorkspaceSelection(wins, {
    focusedWindowId: windowId,
    selectedWindowIds: selected,
  });
}

function selectedMoveTargets(
  wins: readonly AppWindow[],
  selectedWindowIds: readonly string[],
): readonly AppWindow[] {
  const selected = new Set(selectedWindowIds);
  return wins.filter(
    (win) => selected.has(win.id) && isWorkspaceWindowSelectable(win) && win.max !== true,
  );
}

function selectedWindowBounds(targets: readonly AppWindow[]): {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
} | null {
  if (targets.length === 0) return null;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const win of targets) {
    minX = Math.min(minX, win.x);
    minY = Math.min(minY, win.y);
    maxX = Math.max(maxX, win.x + win.w);
    maxY = Math.max(maxY, win.y + win.h);
  }
  return { minX, minY, maxX, maxY };
}

function clampSelectionDelta(
  bounds: NonNullable<ReturnType<typeof selectedWindowBounds>>,
  delta: { readonly dx: number; readonly dy: number },
  viewport: ViewportWorld,
): { readonly dx: number; readonly dy: number } {
  const clamped = clampWorkspaceGroupOrigin(
    {
      ...bounds,
      minX: bounds.minX + delta.dx,
      minY: bounds.minY + delta.dy,
      maxX: bounds.maxX + delta.dx,
      maxY: bounds.maxY + delta.dy,
    },
    viewport,
  );
  const clampedX = clamped.x;
  const clampedY = clamped.y;
  return { dx: clampedX - bounds.minX, dy: clampedY - bounds.minY };
}

export interface MoveSelectedWorkspaceWindowsResult {
  readonly wins: readonly AppWindow[];
  readonly appliedDelta: { readonly dx: number; readonly dy: number };
}

function unchangedSelectionMove(wins: readonly AppWindow[]): MoveSelectedWorkspaceWindowsResult {
  return { wins, appliedDelta: { dx: 0, dy: 0 } };
}

export function moveSelectedWorkspaceWindows(
  wins: readonly AppWindow[],
  selectedWindowIds: readonly string[],
  delta: { readonly dx: number; readonly dy: number },
  viewport: ViewportWorld,
): MoveSelectedWorkspaceWindowsResult {
  if (!Number.isFinite(delta.dx) || !Number.isFinite(delta.dy)) return unchangedSelectionMove(wins);
  if (delta.dx === 0 && delta.dy === 0) return unchangedSelectionMove(wins);
  const targets = selectedMoveTargets(wins, selectedWindowIds);
  const bounds = selectedWindowBounds(targets);
  if (bounds === null) return unchangedSelectionMove(wins);
  const clamped = clampSelectionDelta(bounds, delta, viewport);
  if (clamped.dx === 0 && clamped.dy === 0) return unchangedSelectionMove(wins);
  const targetIds = new Set(targets.map((win) => win.id));
  let changed = false;
  const next = wins.map((win) => {
    if (!targetIds.has(win.id)) return win;
    changed = true;
    return { ...win, x: win.x + clamped.dx, y: win.y + clamped.dy };
  });
  return changed ? { wins: next, appliedDelta: clamped } : unchangedSelectionMove(wins);
}

interface LayoutArgs {
  readonly setWins: Dispatch<SetStateAction<AppWindow[] | null>>;
  readonly worldVP: () => ViewportWorld | null;
}

function stripPrev(w: AppWindow): Omit<AppWindow, "prev"> {
  const rest = { ...w };
  Reflect.deleteProperty(rest, "prev");
  return rest;
}

function hasPrev(w: AppWindow): boolean {
  return "prev" in w;
}

function hasLayoutGeometry(w: AppWindow, next: Pick<AppWindow, "x" | "y" | "w" | "h">): boolean {
  return w.x === next.x && w.y === next.y && w.w === next.w && w.h === next.h;
}

function makeTileAll({ setWins, worldVP }: LayoutArgs): WorkspaceApi["tileAll"] {
  return () =>
    setWins((ws) => {
      if (ws === null || ws.length === 0) return ws;
      const vp = worldVP();
      if (vp === null) return ws;
      const n = ws.length;
      const cols = Math.ceil(Math.sqrt(n));
      const rows = Math.ceil(n / cols);
      const g = 12;
      const cw = (vp.w - g * (cols + 1)) / cols;
      const ch = (vp.h - g * (rows + 1)) / rows;
      let changed = false;
      const next = ws.map((w, i) => {
        const c = i % cols;
        const rr = Math.floor(i / cols);
        const geometry = {
          x: vp.x + g + c * (cw + g),
          y: vp.y + g + rr * (ch + g),
          w: cw,
          h: ch,
        };
        if (
          w.max === false &&
          w.minimized === false &&
          !hasPrev(w) &&
          hasLayoutGeometry(w, geometry)
        ) {
          return w;
        }
        changed = true;
        return {
          ...stripPrev(w),
          max: false,
          minimized: false,
          ...geometry,
        };
      });
      return changed ? next : ws;
    });
}

function makeSplitFront({ setWins, worldVP }: LayoutArgs): WorkspaceApi["splitFront"] {
  return () =>
    setWins((ws) => {
      if (ws === null || ws.length === 0) return ws;
      const vp = worldVP();
      if (vp === null) return ws;
      const ids = [...ws]
        .filter((w) => w.minimized !== true)
        .sort((a, b) => b.z - a.z)
        .slice(0, 2)
        .map((s) => s.id);
      if (ids.length < 2) return ws;
      let changed = false;
      const next = ws.map((w) => {
        const i = ids.indexOf(w.id);
        if (i === 0) {
          const geometry = {
            x: vp.x,
            y: vp.y,
            w: vp.w / 2,
            h: vp.h,
          };
          if (
            w.max === false &&
            w.minimized === false &&
            !hasPrev(w) &&
            hasLayoutGeometry(w, geometry)
          ) {
            return w;
          }
          changed = true;
          return {
            ...stripPrev(w),
            max: false,
            minimized: false,
            ...geometry,
          };
        }
        if (i === 1) {
          const geometry = {
            x: vp.x + vp.w / 2,
            y: vp.y,
            w: vp.w / 2,
            h: vp.h,
          };
          if (
            w.max === false &&
            w.minimized === false &&
            !hasPrev(w) &&
            hasLayoutGeometry(w, geometry)
          ) {
            return w;
          }
          changed = true;
          return {
            ...stripPrev(w),
            max: false,
            minimized: false,
            ...geometry,
          };
        }
        return w;
      });
      return changed ? next : ws;
    });
}

function makeCascade({ setWins, worldVP }: LayoutArgs): WorkspaceApi["cascade"] {
  return () =>
    setWins((ws) => {
      if (ws === null) return ws;
      const vp = worldVP();
      if (vp === null) return ws;
      return ws.map((w, i) => ({
        ...stripPrev(w),
        max: false,
        minimized: false,
        x: vp.x + 24 + i * 30,
        y: vp.y + 24 + i * 30,
        w: Math.min(560, vp.w - 80),
        h: Math.min(420, vp.h - 80),
        z: i + 1,
      }));
    });
}

export function makeLayoutActions(
  args: LayoutArgs,
): Pick<WorkspaceApi, "tileAll" | "splitFront" | "cascade"> {
  return {
    tileAll: makeTileAll(args),
    splitFront: makeSplitFront(args),
    cascade: makeCascade(args),
  };
}

interface SnapArgs {
  readonly setSnapPrev: Dispatch<SetStateAction<SnapPrev | null>>;
  readonly snapZone: RefObject<SnapZone | null>;
  readonly worldVP: () => ViewportWorld | null;
  readonly update: WorkspaceApi["update"];
}

export function makeSnapActions({
  setSnapPrev,
  snapZone,
  worldVP,
  update,
}: SnapArgs): Pick<WorkspaceApi, "setSnap" | "commitSnap"> {
  const setSnap: WorkspaceApi["setSnap"] = (zone) => {
    snapZone.current = zone;
    if (zone === null) {
      setSnapPrev(null);
      return;
    }
    const vp = worldVP();
    if (vp === null) return;
    setSnapPrev(snapMap(vp)[zone]);
  };
  const commitSnap: WorkspaceApi["commitSnap"] = (id) => {
    const zone = snapZone.current;
    snapZone.current = null;
    setSnapPrev(null);
    if (zone === null) return;
    const vp = worldVP();
    if (vp === null) return;
    const target = snapMap(vp)[zone];
    const patch: Partial<AppWindow> = { ...target, max: zone === "maxi" };
    if (zone === "maxi") {
      (patch as { prev: { x: number; y: number; w: number; h: number } }).prev = {
        x: vp.x + 40,
        y: vp.y + 40,
        w: 480,
        h: 360,
      };
    }
    update(id, patch);
  };
  return { setSnap, commitSnap };
}

export interface ConnectArgs {
  readonly onConnectionOutcome?: ((outcome: ConnectionOutcome) => void) | undefined;
  readonly wsRef: RefObject<HTMLElement | null>;
  readonly viewRef: RefObject<View>;
  readonly winsRef: RefObject<AppWindow[]>;
  readonly connsRef: RefObject<Connection[]>;
  readonly winsByIdRef?: RefObject<ReadonlyMap<string, AppWindow>> | undefined;
  readonly connsByIdRef?: RefObject<ReadonlyMap<string, Connection>> | undefined;
  readonly connsByEndpointRef?: RefObject<ReadonlyMap<string, readonly Connection[]>> | undefined;
  readonly connectingRef: RefObject<ConnectingState | null>;
  readonly connectCleanupRef: RefObject<(() => void) | null>;
  readonly focus: WorkspaceApi["focus"];
  readonly setConns: Dispatch<SetStateAction<Connection[]>>;
  readonly setConnecting: Dispatch<SetStateAction<ConnectingState | null>>;
  // Epic #532 — invoked when a Files↔Chat relationship edge is created/removed, with the Files
  // window's resolved absolute root. The composition root (AppShell) binds it to the active chat's
  // connectedScopes so the relationship gesture actually grounds the chat against the folder.
  // Release 0.2.0 — the bind callback returns whether the bind was ACCEPTED; `false` (e.g. the
  // per-chat source limit is reached) vetoes the edge so no dangling ungrounded edge is drawn.
  readonly onScopeBind?:
    | ((
        chatWindowId: string,
        scope: ChatConnectedScope,
        target?: ChatBindingTarget,
      ) => FilesScopeBindReply | Promise<FilesScopeBindReply>)
    | undefined;
  readonly onScopeUnbind?:
    | ((
        chatWindowId: string,
        scope: ChatConnectedScope,
        target?: ChatUnbindTarget,
        connectionId?: string,
      ) => boolean | Promise<boolean>)
    | undefined;
  // Epic #189 Slice 3 M3 — invoked when a Connector↔Chat relationship edge is created/removed,
  // with the selected ChatConnectorSelection from the connector window's cfg. The composition
  // root (AppShell) appends/removes it from the active chat's localKnowledgeScopes.
  readonly onConnectorBind?:
    | ((
        chatWindowId: string,
        scope: ChatConnectorSelection,
        target?: ChatBindingTarget,
      ) => boolean | Promise<boolean>)
    | undefined;
  readonly onConnectorUnbind?:
    | ((
        chatWindowId: string,
        scope: ChatConnectorSelection,
        target?: ChatUnbindTarget,
      ) => boolean | Promise<boolean>)
    | undefined;
  readonly onGitChangeBind?:
    | ((
        chatWindowId: string,
        selection: GitChangeBindSelection,
        target?: ChatBindingTarget,
      ) => ChatGitChangeScope | false | null | Promise<ChatGitChangeScope | false | null>)
    | undefined;
  readonly onGitChangeUnbind?:
    | ((
        chatWindowId: string,
        relationshipId: string,
        target?: ChatUnbindTarget,
      ) => boolean | Promise<boolean>)
    | undefined;
  readonly onConnectionUnbindFailure?: ((error?: unknown) => void) | undefined;
}

export interface GitChangeBindSelection {
  readonly baseRef: string;
  readonly headRef: string;
}

interface BindAcceptance {
  readonly accepted: boolean;
  readonly acknowledgedScope?: ChatConnectedScope;
  readonly gitChangeRelationshipId?: string;
}

interface ConnectionBindingSelection {
  readonly boundScope: ChatConnectedScope | null;
  readonly chatWindowId: string | null;
  readonly connectorScope: ChatConnectorSelection | null;
  readonly gitChangeSelection: GitChangeBindSelection | null;
}

interface ConnectionAttempt {
  readonly fromId: string;
  readonly toId: string;
  readonly boundScope: ChatConnectedScope | null;
  readonly chatWindowId: string | null;
  readonly chatConversationIdAtBind: string | undefined;
  readonly connectorScope: ChatConnectorSelection | null;
  readonly gitChangeSelection: GitChangeBindSelection | null;
  readonly bindingTarget: ChatBindingTarget | undefined;
  readonly hadGitConnectionBeforeBind: boolean;
}

interface BindAcceptanceInput {
  readonly chatWindowId: string | null;
  readonly boundScope: ChatConnectedScope | null;
  readonly connectorScope: ChatConnectorSelection | null;
  readonly gitChangeSelection: GitChangeBindSelection | null;
  readonly onScopeBind: ConnectArgs["onScopeBind"];
  readonly onConnectorBind: ConnectArgs["onConnectorBind"];
  readonly onGitChangeBind: ConnectArgs["onGitChangeBind"];
  readonly target: ChatBindingTarget | undefined;
}

interface ConnectionUnbindAcceptanceInput {
  readonly connectionId: string;
  readonly chatWindowId: string;
  readonly boundScope: ChatConnectedScope | null;
  readonly connectorScope: ChatConnectorSelection | null;
  readonly gitChangeRelationshipId: string | null;
  readonly target: ChatUnbindTarget | undefined;
  readonly onScopeUnbind: ConnectArgs["onScopeUnbind"];
  readonly onConnectorUnbind: ConnectArgs["onConnectorUnbind"];
  readonly onGitChangeUnbind: ConnectArgs["onGitChangeUnbind"];
  readonly onConnectionUnbindFailure: ConnectArgs["onConnectionUnbindFailure"];
}

interface ApplyConnectionInput {
  readonly binding: BindAcceptance;
  readonly fromId: string;
  readonly toId: string;
  readonly chatWindowId: string | null;
  readonly chatConversationIdAtBind: string | undefined;
  readonly boundScope: ChatConnectedScope | null;
  readonly connectorScope: ChatConnectorSelection | null;
  readonly gitChangeSelection: GitChangeBindSelection | null;
}

function isDuplicate(cs: readonly Connection[], a: string, b: string): boolean {
  return cs.some((c) => isConnectionBetween(c, a, b));
}

function isConnectionBetween(c: Connection, a: string, b: string): boolean {
  return (c.a === a && c.b === b) || (c.a === b && c.b === a);
}

function chatWindowIdInPair(a: AppWindow | undefined, b: AppWindow | undefined): string | null {
  if (a?.type === "chat") return a.id;
  if (b?.type === "chat") return b.id;
  return null;
}

function chatConversationId(win: AppWindow | undefined): string | undefined {
  if (win?.type !== "chat") return undefined;
  const chatId = win.cfg["chatId"];
  return typeof chatId === "string" && chatId.length > 0 ? chatId : undefined;
}

function chatProjectPath(win: AppWindow | undefined): string | undefined {
  if (win?.type !== "chat") return undefined;
  const projectPath = win.cfg["projectPath"];
  return typeof projectPath === "string" && projectPath.length > 0 ? projectPath : undefined;
}

export function chatUnbindTarget(win: AppWindow | undefined): ChatUnbindTarget | undefined {
  const conversationId = chatConversationId(win);
  if (conversationId === undefined) return undefined;
  return { conversationId, projectPath: chatProjectPath(win) };
}

function chatBindingTarget(
  chatWindowId: string | null,
  conversationId: string | undefined,
  winById: (id: string) => AppWindow | undefined,
  sourceWindowId: string,
): ChatBindingTarget | undefined {
  if (chatWindowId === null) return undefined;
  const chatWindow = winById(chatWindowId);
  return {
    conversationId,
    sourceWindowId,
    projectPath: chatProjectPath(chatWindow),
    isCurrent: (): boolean =>
      winById(sourceWindowId) !== undefined &&
      chatConversationId(winById(chatWindowId)) === conversationId,
  };
}

function endpointsStillCurrent(
  fromId: string,
  toId: string,
  chatWindowId: string | null,
  chatConversationIdAtBind: string | undefined,
  winById: (id: string) => AppWindow | undefined,
): boolean {
  if (winById(fromId) === undefined || winById(toId) === undefined) return false;
  if (chatWindowId === null) return true;
  return chatConversationId(winById(chatWindowId)) === chatConversationIdAtBind;
}

/** The id of the endpoint on the other side of `c` from `id`, or null when `id` isn't in `c`. */
function otherEndpointId(c: Connection, id: string): string | null {
  if (c.a === id) return c.b;
  if (c.b === id) return c.a;
  return null;
}

/** The window in the pair whose `type` matches, preferring `a`, or null when neither does. */
function windowOfType(a: AppWindow, b: AppWindow, type: AppWindow["type"]): AppWindow | null {
  if (a.type === type) return a;
  if (b.type === type) return b;
  return null;
}

// Resolves whether a Files↔Chat / Connector↔Chat bind was ACCEPTED by the composition root's
// veto callback. Extracted from confirmConnect (cognitive-complexity cleanup): isolates the
// nested accept/veto decision tree so confirmConnect itself stays a linear sequence of steps.
function booleanBindAcceptance(value: boolean | undefined): BindAcceptance {
  return { accepted: value !== false };
}

function gitChangeBindAcceptance(
  scope: ChatGitChangeScope | false | null | undefined,
): BindAcceptance {
  if (scope === false || scope === null || scope === undefined) return { accepted: false };
  return { accepted: true, gitChangeRelationshipId: scope.relationshipId };
}

function resolveScopeBindAcceptance(
  chatWindowId: string | null,
  scope: ChatConnectedScope,
  onScopeBind: ConnectArgs["onScopeBind"],
  target: ChatBindingTarget | undefined,
): Promise<BindAcceptance> | BindAcceptance {
  if (chatWindowId === null) return { accepted: false };
  return Promise.resolve(onScopeBind?.(chatWindowId, scope, target)).then((reply) =>
    typeof reply === "object"
      ? { accepted: true, acknowledgedScope: reply }
      : booleanBindAcceptance(reply),
  );
}

function resolveConnectorBindAcceptance(
  chatWindowId: string | null,
  scope: ChatConnectorSelection,
  onConnectorBind: ConnectArgs["onConnectorBind"],
  target: ChatBindingTarget | undefined,
): Promise<BindAcceptance> | BindAcceptance {
  if (chatWindowId === null || ("podId" in scope && onConnectorBind === undefined))
    return { accepted: false };
  return Promise.resolve(onConnectorBind?.(chatWindowId, scope, target)).then(
    booleanBindAcceptance,
  );
}

function resolveGitChangeBindAcceptance(
  chatWindowId: string | null,
  selection: GitChangeBindSelection,
  onGitChangeBind: ConnectArgs["onGitChangeBind"],
  target: ChatBindingTarget | undefined,
): Promise<BindAcceptance> | BindAcceptance {
  if (chatWindowId === null) return { accepted: false };
  return Promise.resolve(onGitChangeBind?.(chatWindowId, selection, target)).then(
    gitChangeBindAcceptance,
  );
}

function resolveBindAcceptance(
  input: BindAcceptanceInput,
): BindAcceptance | Promise<BindAcceptance> {
  const {
    chatWindowId,
    boundScope,
    connectorScope,
    gitChangeSelection,
    onScopeBind,
    onConnectorBind,
    onGitChangeBind,
    target,
  } = input;
  try {
    if (boundScope !== null) {
      return resolveScopeBindAcceptance(chatWindowId, boundScope, onScopeBind, target);
    }
    if (connectorScope !== null) {
      return resolveConnectorBindAcceptance(chatWindowId, connectorScope, onConnectorBind, target);
    }
    if (gitChangeSelection !== null) {
      return resolveGitChangeBindAcceptance(
        chatWindowId,
        gitChangeSelection,
        onGitChangeBind,
        target,
      );
    }
    return { accepted: true };
  } catch {
    return { accepted: false };
  }
}

async function connectionUnbindAccepted(input: ConnectionUnbindAcceptanceInput): Promise<boolean> {
  const {
    chatWindowId,
    boundScope,
    connectorScope,
    gitChangeRelationshipId,
    target,
    onScopeUnbind,
    onConnectorUnbind,
    onGitChangeUnbind,
    onConnectionUnbindFailure: reportConnectionUnbindFailure,
  } = input;
  try {
    const results: Promise<boolean>[] = [];
    if (boundScope !== null && onScopeUnbind !== undefined) {
      results.push(
        Promise.resolve(onScopeUnbind(chatWindowId, boundScope, target, input.connectionId)),
      );
    }
    if (connectorScope !== null && onConnectorUnbind !== undefined) {
      results.push(Promise.resolve(onConnectorUnbind(chatWindowId, connectorScope, target)));
    }
    if (gitChangeRelationshipId !== null && onGitChangeUnbind !== undefined) {
      results.push(
        Promise.resolve(onGitChangeUnbind(chatWindowId, gitChangeRelationshipId, target)),
      );
    }
    const resolved = await Promise.all(results);
    return resolved.every(Boolean);
  } catch (error) {
    reportConnectionUnbindFailure?.(error);
    return false;
  }
}

function connectionConnectorFields(
  connectorScope: ChatConnectorSelection | null,
): Partial<Pick<Connection, "boundConnectorKind" | "boundConnectorId">> {
  if (connectorScope === null) {
    return {};
  }
  if ("podId" in connectorScope)
    return { boundConnectorKind: connectorScope.kind, boundConnectorId: connectorScope.podId };
  if (connectorScope.kind === "capsule") {
    return {
      boundConnectorKind: "capsule",
      boundConnectorId: connectorScope.capsuleId,
    };
  }
  return {
    boundConnectorKind: "capsule-set",
    boundConnectorId: connectorScope.capsuleSetId,
  };
}

// The bind-time snapshot fields a new Connection carries, derived from what confirmConnect just
// bound. Kept separate from confirmConnect so the nested per-scope-kind object shape doesn't add
// to its cognitive complexity.
function connectionScopeFields(
  chatWindowId: string | null,
  boundScope: ChatConnectedScope | null,
  connectorScope: ChatConnectorSelection | null,
  gitChangeSelection: GitChangeBindSelection | null,
  gitChangeRelationshipId: string | undefined,
): Partial<
  Pick<
    Connection,
    | "boundChatWindowId"
    | "boundRoot"
    | "boundScopeKind"
    | "boundScopeFingerprint"
    | "boundRelativePath"
    | "boundConnectorKind"
    | "boundConnectorId"
    | "boundGitChangeBaseRef"
    | "boundGitChangeHeadRef"
    | "boundGitChangeRelationshipId"
  >
> {
  return {
    ...(chatWindowId !== null ? { boundChatWindowId: chatWindowId } : {}),
    ...(boundScope !== null
      ? {
          boundRoot: boundScope.root,
          boundScopeKind: boundScope.kind,
          boundScopeFingerprint: connectedScopeFingerprint(boundScope),
          boundRelativePath: boundScope.relativePaths[0],
        }
      : {}),
    ...connectionConnectorFields(connectorScope),
    ...(gitChangeSelection !== null
      ? {
          boundGitChangeBaseRef: gitChangeSelection.baseRef,
          boundGitChangeHeadRef: gitChangeSelection.headRef,
        }
      : {}),
    ...(gitChangeRelationshipId !== undefined
      ? { boundGitChangeRelationshipId: gitChangeRelationshipId }
      : {}),
  };
}

function liveConnectorSelectionMatches(
  initial: ChatConnectorSelection | null,
  from: AppWindow | undefined,
  to: AppWindow | undefined,
): boolean {
  if (initial === null || !("podId" in initial)) return true;
  if (from === undefined || to === undefined) return false;
  const current = connectorChatBind(from, to);
  return current?.kind === initial.kind && current.podId === initial.podId;
}

function validConnectionSelection(
  from: AppWindow,
  to: AppWindow,
  gitChange: GitChangeBindSelection | null,
): boolean {
  if (isGitChangeChatPair(from, to) && gitChange === null) return false;
  if (!isLiveConnectorKind(windowOfType(from, to, "connector")?.cfg["selectedKind"])) return true;
  return windowOfType(from, to, "chat") !== null && connectorChatBind(from, to) !== null;
}

function connectionBindingSelection(
  from: AppWindow,
  to: AppWindow,
): ConnectionBindingSelection | null {
  const boundScope = filesChatBindScope(from, to, Date.now());
  const connectorScope = boundScope === null ? connectorChatBind(from, to) : null;
  const isGitChangePair = isGitChangeChatPair(from, to);
  const gitChangeSelection =
    boundScope === null && connectorScope === null && isGitChangePair
      ? gitChangeChatBind(from, to)
      : null;
  if (!validConnectionSelection(from, to, gitChangeSelection)) return null;
  const chatWindowId =
    boundScope !== null || connectorScope !== null || gitChangeSelection !== null
      ? chatWindowIdInPair(from, to)
      : null;
  return { boundScope, chatWindowId, connectorScope, gitChangeSelection };
}

function connectionHasUnbindWork(
  boundScope: ChatConnectedScope | null,
  connectorScope: ChatConnectorSelection | null,
  gitChangeRelationshipId: string | null,
  onScopeUnbind: ConnectArgs["onScopeUnbind"],
  onConnectorUnbind: ConnectArgs["onConnectorUnbind"],
  onGitChangeUnbind: ConnectArgs["onGitChangeUnbind"],
): boolean {
  return (
    (boundScope !== null && onScopeUnbind !== undefined) ||
    (connectorScope !== null && onConnectorUnbind !== undefined) ||
    (gitChangeRelationshipId !== null && onGitChangeUnbind !== undefined)
  );
}

/** Connector-selection id from `w` when it's a connector window matching `selectedKind`. */
function connectorSelectionIdFor(w: AppWindow, selectedKind: string): string | null {
  if (w.type !== "connector" || w.cfg["selectedKind"] !== selectedKind) return null;
  const selectedId = w.cfg["selectedId"];
  // Skip a missing, empty, OR whitespace-only selectedId. The server trims before validating and
  // rejects a blank capsule id with QI_BAD_REQUEST (400); treating a whitespace-only id as "no
  // selection" here keeps the binding a silent skip (parity with the server guard) instead of
  // surfacing an unhelpful 400 on Generate.
  return typeof selectedId === "string" && selectedId.trim().length > 0 ? selectedId : null;
}

/** Legacy whole-snapshot run id from `w` when it is an unscoped figma window. */
function figmaSnapshotRunIdFor(w: AppWindow): string | null {
  if (w.type !== "figma") return null;
  const runId = w.cfg["snapshotRunId"];
  return typeof runId === "string" && runId.trim().length > 0 ? runId : null;
}

// Trim → drop empties → dedupe → sort so the scope is canonical: two windows that selected the
// same screens in a different order (or with duplicates) dedupe to one source, and the server
// envelope id derived from the scope is stable.
function parseSelectedScreenIds(raw: unknown): readonly string[] {
  if (typeof raw !== "string" || raw.trim().length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const cleaned = parsed
      .filter((value): value is string => typeof value === "string" && value.trim() !== "")
      .map((value) => value.trim());
    return [...new Set(cleaned)].sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

function selectedScreenIdsForFigmaWindow(w: AppWindow): readonly string[] {
  const parsed = parseSelectedScreenIds(w.cfg["selectedScreenIdsJson"]);
  if (parsed.length > 0) return parsed;
  const screenId = w.cfg["screenId"];
  return typeof screenId === "string" && screenId.trim().length > 0 ? [screenId.trim()] : [];
}

// A figmaView/figmaJson window is SCOPED — it carries selectedScreenIdsJson and/or
// selectedScreenName. If such a window's scope cannot be resolved (missing, corrupt, or over-cap
// persisted JSON the persistence layer dropped on reload), it must contribute NOTHING — never
// silently widen to the whole board. Only a genuinely unscoped figma window (no scope marker at
// all) ingests the full snapshot. This is the UI half of the no-leak guarantee; the server
// enforces the same invariant on the wire.
function isScopedFigmaWindow(w: AppWindow): boolean {
  const rawScreenIdsJson = w.cfg["selectedScreenIdsJson"];
  const screenName = w.cfg["selectedScreenName"];
  return (
    w.type === "figmaJson" ||
    w.type === "figmaView" ||
    rawScreenIdsJson !== undefined ||
    (typeof screenName === "string" && screenName.trim().length > 0)
  );
}

function figmaSnapshotLabel(w: AppWindow, runId: string, screenIds: readonly string[]): string {
  const screenName = w.cfg["selectedScreenName"];
  if (screenIds.length === 0 || typeof screenName !== "string" || screenName.trim().length === 0) {
    return runId;
  }
  return w.type === "figmaJson" ? `JSON · ${screenName}` : screenName;
}

/** Figma-snapshot QI source candidate from `w`, keyed for dedup, or null when `w` doesn't qualify. */
function figmaSnapshotSourceFor(
  w: AppWindow,
): { key: string; source: QualityIntelligenceFigmaSnapshotSource } | null {
  if (w.type !== "figma" && w.type !== "figmaView" && w.type !== "figmaJson") return null;
  const runId = w.cfg["snapshotRunId"];
  if (typeof runId !== "string" || runId.trim().length === 0) return null;
  const screenIds = selectedScreenIdsForFigmaWindow(w);
  if (isScopedFigmaWindow(w) && screenIds.length === 0) return null;
  return {
    key: `${runId}:${screenIds.join(",") || "*"}`,
    source: {
      kind: "figma-snapshot",
      label: figmaSnapshotLabel(w, runId, screenIds),
      snapshotRunId: runId,
      ...(screenIds.length > 0 ? { screenIds } : {}),
    },
  };
}

/** Standalone Figma-image QI source candidate from `w`, keyed for dedup, or null when it doesn't qualify. */
function imageSourceFor(
  w: AppWindow,
): { key: string; source: QualityIntelligenceImageSource } | null {
  if (w.type !== "figmaImage") return null;
  const runId = w.cfg["snapshotRunId"];
  const screenId = w.cfg["screenId"];
  if (typeof runId !== "string" || runId.trim().length === 0) return null;
  if (typeof screenId !== "string" || screenId.trim().length === 0) return null;
  const screenName = w.cfg["selectedScreenName"];
  const label =
    typeof screenName === "string" && screenName.trim().length > 0
      ? `Image · ${screenName}`
      : `Image · ${screenId}`;
  return {
    key: `${runId}:${screenId}`,
    source: {
      kind: "image",
      label,
      sourceKind: "figma-snapshot-screen",
      snapshotRunId: runId,
      screenId,
    },
  };
}

type ConnectApi = Omit<
  Pick<
    WorkspaceApi,
    | "startConnect"
    | "confirmConnect"
    | "cancelConnect"
    | "removeConn"
    | "connect"
    | "linkedFilesRoot"
    | "linkedFilesContext"
    | "linkedAllFilesRoots"
    | "linkedConnectorCapsuleIds"
    | "linkedConnectorCapsuleSetIds"
    | "linkedFigmaSnapshotRunIds"
    | "linkedFigmaSnapshotSources"
    | "linkedImageSources"
    | "linkedGitChangeComparisons"
  >,
  "linkedFigmaSnapshotSources" | "linkedImageSources" | "linkedGitChangeComparisons"
> & {
  readonly linkedFigmaSnapshotSources: NonNullable<WorkspaceApi["linkedFigmaSnapshotSources"]>;
  readonly linkedImageSources: NonNullable<WorkspaceApi["linkedImageSources"]>;
  readonly linkedGitChangeComparisons: NonNullable<WorkspaceApi["linkedGitChangeComparisons"]>;
};

// Click-to-Connect flow (replaces the old pointerdown→drag→pointerup gesture):
//   1. startConnect(from): rubber-band Bezier follows the cursor live
//   2. confirmConnect(to): clicks on a valid target window snap the link in
//   3. cancelConnect(): ESC, background click, or same-port re-click cancel
// Synchronous reads of the live connecting state go through connectingRef so
// confirmConnect (fired from a child component) sees the latest source.
export function makeConnectActions(args: ConnectArgs): ConnectApi {
  const {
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
    onScopeBind,
    onScopeUnbind,
    onConnectorBind,
    onConnectorUnbind,
    onGitChangeBind,
    onGitChangeUnbind,
    onConnectionUnbindFailure: reportConnectionUnbindFailure,
    onConnectionOutcome,
  } = args;
  const reportConnectionOutcome = (outcome: ConnectionOutcome): void => {
    onConnectionOutcome?.(outcome);
  };
  const reportAttemptOutcome = (attempt: ConnectionAttempt, accepted: boolean): void =>
    reportConnectionOutcome(
      accepted
        ? { kind: "connected", fromId: attempt.fromId, toId: attempt.toId }
        : { kind: "rejected" },
    );

  const winById = (id: string): AppWindow | undefined =>
    winsByIdRef?.current.get(id) ?? winsRef.current.find((w) => w.id === id);
  const connById = (id: string): Connection | undefined =>
    connsByIdRef?.current.get(id) ?? connsRef.current.find((c) => c.id === id);
  const connectionsFor = (id: string): readonly Connection[] =>
    connsByEndpointRef?.current.get(id) ?? connsRef.current.filter((c) => c.a === id || c.b === id);
  const pendingConnectionRemovals = new Set<string>();
  const removeStoredConnection = (id: string): void => {
    setConns((connections) => connections.filter((connection) => connection.id !== id));
  };
  const removeStoredConnectionBetween = (fromId: string, toId: string): void => {
    setConns((connections) =>
      connections.filter((connection) => !isConnectionBetween(connection, fromId, toId)),
    );
  };
  // The window on the other end of `c` from `id`, resolved through winById, or null when the
  // connection doesn't touch `id` or the other endpoint no longer exists.
  const connectedWindow = (c: Connection, id: string): AppWindow | null => {
    const otherId = otherEndpointId(c, id);
    return otherId === null ? null : (winById(otherId) ?? null);
  };

  const clearConnect = (): void => {
    if (connectCleanupRef.current !== null) {
      connectCleanupRef.current();
      connectCleanupRef.current = null;
    }
    connectingRef.current = null;
    setConnecting(null);
  };
  const cancelConnect: WorkspaceApi["cancelConnect"] = () => {
    const cancelled = connectingRef.current !== null;
    if (cancelled) {
      reportConnectionOutcome({ kind: "cancelled" });
    }
    clearConnect();
    return cancelled;
  };

  // Applies a confirmed connect gesture once the bind veto has resolved: re-checks both endpoints
  // are still live, appends the Connection (with its bind-time scope snapshot) unless it's a
  // duplicate, and focuses the target. Split out of confirmConnect so the promise continuation
  // doesn't add nested branches to confirmConnect's own complexity.
  const applyConnection = (input: ApplyConnectionInput): boolean => {
    const {
      binding,
      fromId,
      toId,
      chatWindowId,
      chatConversationIdAtBind,
      boundScope,
      connectorScope,
      gitChangeSelection,
    } = input;
    if (!binding.accepted) return false;
    if (!endpointsStillCurrent(fromId, toId, chatWindowId, chatConversationIdAtBind, winById))
      return false;
    if (!liveConnectorSelectionMatches(connectorScope, winById(fromId), winById(toId)))
      return false;
    // Snapshot WHAT the edge bound at bind time. Unbind paths (removeConn / close teardown) must
    // use this snapshot: re-deriving from the window's current cfg unbinds the wrong source after
    // the user navigated the Files window or re-selected another capsule.
    setConns((cs) => {
      const retained =
        connectorScope !== null && "podId" in connectorScope
          ? cs.filter(
              (edge) =>
                edge.boundConnectorKind !== connectorScope.kind ||
                edge.boundChatWindowId !== chatWindowId,
            )
          : cs;
      return isDuplicate(retained, fromId, toId)
        ? retained
        : [
            ...retained,
            {
              id: `${fromId}~${toId}`,
              a: fromId,
              b: toId,
              ...connectionScopeFields(
                chatWindowId,
                binding.acknowledgedScope ?? boundScope,
                connectorScope,
                gitChangeSelection,
                binding.gitChangeRelationshipId,
              ),
            },
          ];
    });
    focus(toId);
    return true;
  };

  const updateConnectionScope = (
    fromId: string,
    toId: string,
    fields: Partial<Connection>,
  ): void => {
    setConns((connections) =>
      connections.map((connection) =>
        isConnectionBetween(connection, fromId, toId) ? { ...connection, ...fields } : connection,
      ),
    );
  };

  const applyOptimisticGitConnection = (
    fromId: string,
    toId: string,
    chatWindowId: string | null,
    chatConversationIdAtBind: string | undefined,
    gitChangeSelection: GitChangeBindSelection,
  ): void => {
    applyConnection({
      binding: { accepted: true },
      fromId,
      toId,
      chatWindowId,
      chatConversationIdAtBind,
      boundScope: null,
      connectorScope: null,
      gitChangeSelection,
    });
  };

  const releaseAcceptedGitConnection = (
    attempt: ConnectionAttempt,
    binding: BindAcceptance,
  ): void => {
    const relationshipId = binding.gitChangeRelationshipId;
    const conversationId = attempt.chatConversationIdAtBind;
    if (
      relationshipId === undefined ||
      conversationId === undefined ||
      attempt.chatWindowId === null
    )
      return;
    const target: ChatUnbindTarget = {
      conversationId,
      projectPath: attempt.bindingTarget?.projectPath,
    };
    if (onGitChangeUnbind === undefined) {
      reportConnectionUnbindFailure?.();
      return;
    }
    try {
      void Promise.resolve(onGitChangeUnbind(attempt.chatWindowId, relationshipId, target)).then(
        (accepted) => {
          if (!accepted) reportConnectionUnbindFailure?.();
        },
        (error: unknown) => {
          reportConnectionUnbindFailure?.(error);
        },
      );
    } catch (error) {
      reportConnectionUnbindFailure?.(error);
    }
  };

  const settleOptimisticGitConnection = (
    attempt: ConnectionAttempt,
    binding: BindAcceptance,
  ): void => {
    const { fromId, toId, chatWindowId, chatConversationIdAtBind, gitChangeSelection } = attempt;
    if (!binding.accepted) {
      if (!attempt.hadGitConnectionBeforeBind) removeStoredConnectionBetween(fromId, toId);
      return;
    }
    if (!endpointsStillCurrent(fromId, toId, chatWindowId, chatConversationIdAtBind, winById)) {
      if (!attempt.hadGitConnectionBeforeBind) removeStoredConnectionBetween(fromId, toId);
      releaseAcceptedGitConnection(attempt, binding);
      return;
    }
    if (!isDuplicate(connsRef.current, fromId, toId)) {
      releaseAcceptedGitConnection(attempt, binding);
      return;
    }
    updateConnectionScope(
      fromId,
      toId,
      connectionScopeFields(
        chatWindowId,
        null,
        null,
        gitChangeSelection,
        binding.gitChangeRelationshipId,
      ),
    );
    focus(toId);
  };

  const connectionAttemptFor = (
    fromId: string,
    toId: string,
    from: AppWindow | undefined,
    to: AppWindow | undefined,
  ): ConnectionAttempt | "already-connected" | null => {
    if (from === undefined || to === undefined || !canConnect(from.type, to.type)) return null;
    const selection = connectionBindingSelection(from, to);
    if (selection === null) return null;
    const { boundScope, chatWindowId, connectorScope, gitChangeSelection } = selection;
    // #3506 review — a Git↔Chat pair already bound by an existing edge must not go through
    // onGitChangeBind again: the server would mint a new relationship and the settle step would
    // overwrite the edge's `boundGitChangeRelationshipId`, orphaning the original relationship
    // on the server (disconnect only unbinds the id currently on the edge). One edge, one
    // relationship — reject the duplicate before the callback is ever called.
    if (gitChangeSelection !== null && isDuplicate(connsRef.current, fromId, toId))
      return "already-connected";
    const chatConversationIdAtBind =
      chatWindowId === null ? undefined : chatConversationId(winById(chatWindowId));
    return {
      fromId,
      toId,
      boundScope,
      chatWindowId,
      chatConversationIdAtBind,
      connectorScope,
      gitChangeSelection,
      bindingTarget: chatBindingTarget(
        chatWindowId,
        chatConversationIdAtBind,
        winById,
        fromId === chatWindowId ? toId : fromId,
      ),
      // With the duplicate-guard above, a Git↔Chat attempt that reaches this point never had a
      // prior connection between the pair. `hadGitConnectionBeforeBind` therefore stays false
      // for the Git case and always reflects a first-time bind.
      hadGitConnectionBeforeBind: false,
    };
  };

  const attemptEndpointsCurrent = (attempt: ConnectionAttempt): boolean =>
    endpointsStillCurrent(
      attempt.fromId,
      attempt.toId,
      attempt.chatWindowId,
      attempt.chatConversationIdAtBind,
      winById,
    );

  const applyAcceptedConnectionAttempt = (
    attempt: ConnectionAttempt,
    binding: BindAcceptance,
  ): void => {
    if (attempt.gitChangeSelection !== null) {
      settleOptimisticGitConnection(attempt, binding);
      reportAttemptOutcome(
        attempt,
        binding.accepted &&
          attemptEndpointsCurrent(attempt) &&
          isDuplicate(connsRef.current, attempt.fromId, attempt.toId),
      );
      return;
    }
    const applied = applyConnection({
      binding,
      fromId: attempt.fromId,
      toId: attempt.toId,
      chatWindowId: attempt.chatWindowId,
      chatConversationIdAtBind: attempt.chatConversationIdAtBind,
      boundScope: attempt.boundScope,
      connectorScope: attempt.connectorScope,
      gitChangeSelection: null,
    });
    reportAttemptOutcome(attempt, applied);
  };

  const rollbackRejectedConnectionAttempt = (attempt: ConnectionAttempt): void => {
    reportAttemptOutcome(attempt, false);
    if (attempt.gitChangeSelection !== null && !attempt.hadGitConnectionBeforeBind) {
      removeStoredConnectionBetween(attempt.fromId, attempt.toId);
    }
  };

  const resolveConnectionAttempt = (attempt: ConnectionAttempt): void => {
    const accepted = resolveBindAcceptance({
      chatWindowId: attempt.chatWindowId,
      boundScope: attempt.boundScope,
      connectorScope: attempt.connectorScope,
      gitChangeSelection: attempt.gitChangeSelection,
      onScopeBind,
      onConnectorBind,
      onGitChangeBind,
      target: attempt.bindingTarget,
    });
    void Promise.resolve(accepted)
      .then((binding) => applyAcceptedConnectionAttempt(attempt, binding))
      .catch(() => rollbackRejectedConnectionAttempt(attempt));
  };

  const beginConnectionAttempt = (attempt: ConnectionAttempt): void => {
    if (attempt.gitChangeSelection !== null) {
      applyOptimisticGitConnection(
        attempt.fromId,
        attempt.toId,
        attempt.chatWindowId,
        attempt.chatConversationIdAtBind,
        attempt.gitChangeSelection,
      );
    }
    resolveConnectionAttempt(attempt);
  };

  const confirmConnect: WorkspaceApi["confirmConnect"] = (toId, e) => {
    e.preventDefault();
    e.stopPropagation();
    const c = connectingRef.current;
    if (c === null) return;
    const attempt = connectionAttemptFor(c.from, toId, winById(c.from), winById(toId));
    if (attempt === "already-connected") {
      reportConnectionOutcome({ kind: "connected", fromId: c.from, toId });
    } else if (attempt === null) {
      reportConnectionOutcome({ kind: "not-connected" });
    } else {
      reportConnectionOutcome({ kind: "pending" });
      beginConnectionAttempt(attempt);
    }
    clearConnect();
  };

  const startConnect: WorkspaceApi["startConnect"] = (fromId, e) => {
    e.preventDefault();
    e.stopPropagation();
    // Toggle: clicking the same source port a second time cancels.
    if (connectingRef.current !== null && connectingRef.current.from === fromId) {
      cancelConnect();
      return;
    }
    const el = wsRef.current;
    if (el === null) return;
    const r = el.getBoundingClientRect();
    const v = viewRef.current;
    const toWX = (cx: number): number => (cx - r.left - v.x) / v.zoom;
    const toWY = (cy: number): number => (cy - r.top - v.y) / v.zoom;
    // Defensive: a previous flow's listener could still be live (e.g. user
    // clicks a different port without first cancelling). Drop it cleanly.
    if (connectCleanupRef.current !== null) {
      connectCleanupRef.current();
      connectCleanupRef.current = null;
    }
    const initial: ConnectingState = { from: fromId, x: toWX(e.clientX), y: toWY(e.clientY) };
    connectingRef.current = initial;
    setConnecting(initial);
    let latestMove: PointerEvent | null = null;
    let frame: number | null = null;
    const flushMove = (): void => {
      frame = null;
      const ev = latestMove;
      if (ev === null) return;
      const next: ConnectingState = { from: fromId, x: toWX(ev.clientX), y: toWY(ev.clientY) };
      connectingRef.current = next;
      setConnecting(next);
    };
    const move = (ev: PointerEvent): void => {
      latestMove = ev;
      if (frame !== null) return;
      frame = window.requestAnimationFrame(flushMove);
    };
    window.addEventListener("pointermove", move);
    connectCleanupRef.current = (): void => {
      window.removeEventListener("pointermove", move);
      if (frame !== null) {
        window.cancelAnimationFrame(frame);
        frame = null;
      }
    };
  };

  const removeConn: WorkspaceApi["removeConn"] = (id, options): void => {
    // Epic #532 — if the removed edge was a Files↔Chat binding, unbind that folder from the chat.
    // Epic #189 Slice 3 M3 — if the removed edge was a Connector↔Chat binding, unbind that scope.
    // Release 0.2.0 — prefer the bind-time snapshot stored on the Connection: the window's
    // current cfg may have moved on (Files window navigated elsewhere, another capsule selected),
    // and re-deriving from it would unbind the WRONG source. Falls back to cfg-derivation for
    // edges persisted before the snapshot fields existed.
    const conn = connById(id);
    if (conn === undefined || options?.unbind === false) {
      removeStoredConnection(id);
      return;
    }
    const a = winById(conn.a);
    const b = winById(conn.b);
    const bothLive = a !== undefined && b !== undefined;
    const chatWindowId = conn.boundChatWindowId ?? (bothLive ? chatWindowIdInPair(a, b) : null);
    const target = chatUnbindTarget(chatWindowId === null ? undefined : winById(chatWindowId));
    const boundScope = bothLive ? connectionTeardownScope(conn, a, b) : boundScopeOf(conn);
    const connectorScope =
      boundConnectorScopeOf(conn) ?? (bothLive ? connectorChatBind(a, b) : null);
    const gitChangeRelationshipId = boundGitChangeRelationshipIdOf(conn);
    const hasUnbindWork = connectionHasUnbindWork(
      boundScope,
      connectorScope,
      gitChangeRelationshipId,
      onScopeUnbind,
      onConnectorUnbind,
      onGitChangeUnbind,
    );
    if (chatWindowId === null || !hasUnbindWork) {
      removeStoredConnection(id);
      return;
    }
    if (pendingConnectionRemovals.has(id)) return;
    pendingConnectionRemovals.add(id);
    void connectionUnbindAccepted({
      connectionId: id,
      chatWindowId,
      boundScope,
      connectorScope,
      gitChangeRelationshipId,
      target,
      onScopeUnbind,
      onConnectorUnbind,
      onGitChangeUnbind,
      onConnectionUnbindFailure: reportConnectionUnbindFailure,
    }).then((accepted): void => {
      pendingConnectionRemovals.delete(id);
      if (accepted) removeStoredConnection(id);
    });
  };

  const connect: WorkspaceApi["connect"] = (a, b) => {
    const left = winById(a);
    const right = winById(b);
    if (left === undefined || right === undefined || !canConnect(left.type, right.type)) return;
    // Every connector-to-chat pair binds the pod into the chat, as a drawn connection does
    // ("Use in chat"); a live Pod needs that binding before it may connect at all.
    if (
      isLiveConnectorKind(windowOfType(left, right, "connector")?.cfg["selectedKind"]) ||
      connectorChatBind(left, right) !== null
    ) {
      const attempt = connectionAttemptFor(a, b, left, right);
      if (attempt !== null && attempt !== "already-connected") beginConnectionAttempt(attempt);
      return;
    }
    setConns((cs) => (isDuplicate(cs, a, b) ? cs : [...cs, { id: `${a}~${b}`, a, b }]));
  };

  const filesContextFor = (w: AppWindow): FilesWindowContext | null => {
    if (w.type !== "files") return null;
    const root = preferredRoot(w);
    // No real root available — do not fabricate a sentinel (mirrors resolvedFilesRoot).
    // Returning null prevents a spurious "Context src/" badge in the Chat header and avoids
    // forwarding a non-absolute path to the QI Generate route.
    if (root === null || !isAbsoluteRoot(root)) return null;
    const active = w.cfg["activeFilePath"];
    return {
      id: w.id,
      root,
      ...(typeof active === "string" && active.length > 0 ? { activeFilePath: active } : {}),
    };
  };

  const linkedFilesContext: WorkspaceApi["linkedFilesContext"] = (id) => {
    // Collect EVERY Files window connected to `id`. A hub can be connected to several Files windows
    // plus connector/figma windows (CONNECTABLE.quality). Skip non-files connections instead of
    // stopping at the first one — a connector/figma edge that happens to precede the files edge in
    // connection order must NOT hide a Files window connected afterwards (Issue #714).
    const filesWindows: AppWindow[] = [];
    for (const c of connectionsFor(id)) {
      const w = connectedWindow(c, id);
      if (w?.type !== "files") continue;
      filesWindows.push(w);
    }
    if (filesWindows.length === 0) return null;
    // Prefer the most recently focused (highest-z) connected Files window that HAS a focused file, so
    // a Fachkonzept focused in ANY connected Files window — not just the first-connected — becomes the
    // single-file run source and switching focus live-updates the binding. Fall back to the highest-z
    // connected Files window when none has a focused file (folder binding, unchanged behaviour).
    const byZDesc = [...filesWindows].sort((a, b) => b.z - a.z);
    const focused = byZDesc.find((w) => {
      const active = w.cfg["activeFilePath"];
      return typeof active === "string" && active.length > 0;
    });
    const chosen = focused ?? byZDesc[0];
    return chosen === undefined ? null : filesContextFor(chosen);
  };

  const linkedFilesRoot: WorkspaceApi["linkedFilesRoot"] = (id) =>
    linkedFilesContext(id)?.root ?? null;

  const linkedAllFilesRoots: WorkspaceApi["linkedAllFilesRoots"] = (id) => {
    const seen = new Set<string>();
    const roots: string[] = [];
    for (const c of connectionsFor(id)) {
      if (roots.length >= MAX_SCOPES) break;
      const w = connectedWindow(c, id);
      if (w === null) continue;
      const root = resolvedFilesRoot(w);
      if (root === null || seen.has(root)) continue;
      seen.add(root);
      roots.push(root);
    }
    return roots;
  };

  // Epic #710 #718 — read the selected id of the given kind ("capsule" or "capsule-set") from
  // every connected Connector window, deduped and capped at MAX_SCOPES. Both QI capsule and
  // capsule-set sources flow through this one reader so the hub can bind either (Issue #716/#718).
  const linkedConnectorSelectionIds = (id: string, selectedKind: string): readonly string[] => {
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const c of connectionsFor(id)) {
      if (ids.length >= MAX_SCOPES) break;
      const w = connectedWindow(c, id);
      const selectedId = w === null ? null : connectorSelectionIdFor(w, selectedKind);
      if (selectedId === null || seen.has(selectedId)) continue;
      seen.add(selectedId);
      ids.push(selectedId);
    }
    return ids;
  };

  const linkedConnectorCapsuleIds: WorkspaceApi["linkedConnectorCapsuleIds"] = (id) =>
    linkedConnectorSelectionIds(id, "capsule");

  const linkedConnectorCapsuleSetIds: WorkspaceApi["linkedConnectorCapsuleSetIds"] = (id) =>
    linkedConnectorSelectionIds(id, "capsule-set");

  // Epic #750 #756 — legacy fallback for whole-snapshot sources. Scoped Figma View/JSON windows
  // are exposed through linkedFigmaSnapshotSources so they cannot be widened to a whole snapshot.
  // Deduped and capped at MAX_SCOPES, matching the connector capsule reader above — including its
  // whitespace-only skip: a blank run id would be rejected server-side, so treat it as "no selection"
  // and skip it rather than emit an unusable figma-snapshot source on Generate.
  const linkedFigmaSnapshotRunIds: WorkspaceApi["linkedFigmaSnapshotRunIds"] = (id) => {
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const c of connectionsFor(id)) {
      if (ids.length >= MAX_SCOPES) break;
      const w = connectedWindow(c, id);
      const runId = w === null ? null : figmaSnapshotRunIdFor(w);
      if (runId === null || seen.has(runId)) continue;
      seen.add(runId);
      ids.push(runId);
    }
    return ids;
  };

  const linkedFigmaSnapshotSources: NonNullable<WorkspaceApi["linkedFigmaSnapshotSources"]> = (
    id,
  ) => {
    const seen = new Set<string>();
    const sources: QualityIntelligenceFigmaSnapshotSource[] = [];
    for (const c of connectionsFor(id)) {
      if (sources.length >= MAX_SCOPES) break;
      const w = connectedWindow(c, id);
      const candidate = w === null ? null : figmaSnapshotSourceFor(w);
      if (candidate === null || seen.has(candidate.key)) continue;
      seen.add(candidate.key);
      sources.push(candidate.source);
    }
    return sources;
  };

  const linkedImageSources: NonNullable<WorkspaceApi["linkedImageSources"]> = (id) => {
    const seen = new Set<string>();
    const sources: QualityIntelligenceImageSource[] = [];
    for (const c of connectionsFor(id)) {
      if (sources.length >= MAX_SCOPES) break;
      const w = connectedWindow(c, id);
      const candidate = w === null ? null : imageSourceFor(w);
      if (candidate === null || seen.has(candidate.key)) continue;
      seen.add(candidate.key);
      sources.push(candidate.source);
    }
    return sources;
  };

  const linkedGitChangeComparisons: NonNullable<WorkspaceApi["linkedGitChangeComparisons"]> = (
    id,
  ) => {
    const comparisons: WorkspaceLinkedGitChangeComparison[] = [];
    for (const c of connectionsFor(id)) {
      if (comparisons.length >= MAX_SCOPES) break;
      const w = connectedWindow(c, id);
      const comparison = w?.type === "governedGit" ? boundGitChangeComparisonOf(c) : null;
      if (comparison !== null) comparisons.push(comparison);
    }
    return comparisons;
  };

  return {
    startConnect,
    confirmConnect,
    cancelConnect,
    removeConn,
    connect,
    linkedFilesRoot,
    linkedFilesContext,
    linkedAllFilesRoots,
    linkedConnectorCapsuleIds,
    linkedConnectorCapsuleSetIds,
    linkedFigmaSnapshotRunIds,
    linkedFigmaSnapshotSources,
    linkedImageSources,
    linkedGitChangeComparisons,
  };
}

// ─── M3 (#532) pure scope-list helpers (exported for tests) ─────────────────

export const MAX_SCOPES = 16;

/** True when `root` is a non-empty absolute POSIX or Windows path. */
function isAbsoluteRoot(root: string): boolean {
  return root.length > 0 && (root.startsWith("/") || /^[A-Za-z]:[/\\]/u.test(root));
}

function isCodingRepositoryRootBinding(w: AppWindow): boolean {
  return w.cfg["rootBinding"] === "coding-repository";
}

function hasManagedTaskWorkspaceDrift(w: AppWindow): boolean {
  const configuredRoot = w.cfg["root"];
  return (
    typeof configuredRoot === "string" &&
    configuredRoot.length > 0 &&
    !isManagedTaskWorktreePath(configuredRoot) &&
    isManagedTaskWorktreePath(w.cfg["resolvedRoot"])
  );
}

/**
 * Prefers the resolved root over the configured root when both are present, non-empty strings.
 * Repository-bound Files windows and legacy windows with managed-worktree drift are exceptions:
 * their configured root is the product contract, so a stale resolvedRoot must not leak into Chat
 * source scopes as an unreadable `.keiko/.../task-workspaces/...` root.
 */
function preferredRoot(w: AppWindow): string | null {
  const configuredRoot = w.cfg["root"];
  if (
    typeof configuredRoot === "string" &&
    configuredRoot.length > 0 &&
    (isCodingRepositoryRootBinding(w) || hasManagedTaskWorkspaceDrift(w))
  ) {
    return configuredRoot;
  }
  const resolvedRoot = w.cfg["resolvedRoot"];
  if (typeof resolvedRoot === "string" && resolvedRoot.length > 0) return resolvedRoot;
  return typeof configuredRoot === "string" && configuredRoot.length > 0 ? configuredRoot : null;
}

/**
 * Strips trailing path separators from an absolute root, normalising Windows backslashes to
 * forward slashes. Windows drive roots ("C:/") are kept intact — trimming them would produce
 * an invalid path. Mirrors the trimTrailingSeparators() logic in connectedSources.ts so that
 * dedup comparisons in appendScope are resilient to trailing-slash differences.
 */
function normaliseRoot(root: string): string {
  // Windows drive root: keep the trailing slash that follows the colon (C:/ or C:\).
  if (/^[A-Za-z]:[/\\]?$/u.test(root)) return root.replaceAll("\\", "/");
  return stripTrailingSlashes(root.replaceAll("\\", "/"));
}

/**
 * Resolves the real absolute root of a Files window.
 * Returns null when only the "src" sentinel fallback would apply — the spec
 * says we must NOT bind that fallback as a connectedScope.
 */
export function resolvedFilesRoot(w: AppWindow): string | null {
  if (w.type !== "files") return null;
  const root = preferredRoot(w);
  return root !== null && isAbsoluteRoot(root) ? root : null;
}

function normaliseRelativePath(path: string): string {
  return stripTrailingSlashes(path.replaceAll("\\", "/").replace(/^\/+/u, ""));
}

function scopeMatches(a: ChatConnectedScope, b: ChatConnectedScope): boolean {
  const identity = chatConnectedScopeIdentity(a);
  return identity !== null && identity === chatConnectedScopeIdentity(b);
}

/** Only canonical Chat scopes can restore a private persisted edge snapshot. */
export function restoredConnectionScope(
  connection: Pick<Connection, "boundScopeFingerprint"> | undefined,
  canonicalScopes: readonly ChatConnectedScope[],
): ChatConnectedScope | null {
  const digest = connection?.boundScopeFingerprint;
  if (!isConnectedScopeFingerprint(digest)) return null;
  const matching = canonicalScopes.filter((scope) => connectedScopeFingerprint(scope) === digest);
  return matching.length === 1 ? (matching[0] ?? null) : null;
}

export function filesVisibleScope(w: AppWindow, connectedAtMs: number): ChatConnectedScope | null {
  const root = resolvedFilesRoot(w);
  if (root === null) return null;
  const activeFile = w.cfg["activeFilePath"];
  if (typeof activeFile === "string" && activeFile.length > 0) {
    return {
      kind: "files",
      relativePaths: [normaliseRelativePath(activeFile)],
      root: normaliseRoot(root),
      connectedAtMs,
    };
  }
  const activeDirectory = w.cfg["activeDirectoryPath"];
  if (typeof activeDirectory === "string" && activeDirectory.length > 0) {
    return {
      kind: "directory",
      relativePaths: [normaliseRelativePath(activeDirectory)],
      root: normaliseRoot(root),
      connectedAtMs,
    };
  }
  return {
    kind: "workspace-root",
    relativePaths: [],
    root: normaliseRoot(root),
    connectedAtMs,
  };
}

/**
 * For a window pair, returns the Files window's resolved root when exactly one side is a Files
 * window and the other is a Chat window; otherwise null. Used to detect a Files↔Chat binding edge.
 */
export function filesChatBindRoot(a: AppWindow, b: AppWindow): string | null {
  const files = windowOfType(a, b, "files");
  const chat = windowOfType(a, b, "chat");
  if (files === null || chat === null) return null;
  return resolvedFilesRoot(files);
}

export function filesChatBindScope(
  a: AppWindow,
  b: AppWindow,
  connectedAtMs: number,
): ChatConnectedScope | null {
  const files = windowOfType(a, b, "files");
  const chat = windowOfType(a, b, "chat");
  if (files === null || chat === null) return null;
  return filesVisibleScope(files, connectedAtMs);
}

export function boundScopeOf(conn: {
  readonly boundRoot?: string;
  readonly boundScopeKind?: string;
  readonly boundRelativePath?: string;
}): ChatConnectedScope | null {
  if (typeof conn.boundRoot !== "string" || conn.boundRoot.length === 0) return null;
  const connectedAtMs = Date.now();
  if (conn.boundScopeKind === "directory") {
    if (typeof conn.boundRelativePath !== "string" || conn.boundRelativePath.length === 0) {
      return null;
    }
    return {
      kind: "directory",
      relativePaths: [normaliseRelativePath(conn.boundRelativePath)],
      root: normaliseRoot(conn.boundRoot),
      connectedAtMs,
    };
  }
  if (conn.boundScopeKind === "files") {
    if (typeof conn.boundRelativePath !== "string" || conn.boundRelativePath.length === 0) {
      return null;
    }
    return {
      kind: "files",
      relativePaths: [normaliseRelativePath(conn.boundRelativePath)],
      root: normaliseRoot(conn.boundRoot),
      connectedAtMs,
    };
  }
  return {
    kind: "workspace-root",
    relativePaths: [],
    root: normaliseRoot(conn.boundRoot),
    connectedAtMs,
  };
}

/** A rootless trigger carries no authority; the shell must resolve elided ownership. */
export function connectionTeardownScope(
  connection: Connection,
  a: AppWindow,
  b: AppWindow,
): ChatConnectedScope | null {
  if (windowOfType(a, b, "files") === null || windowOfType(a, b, "chat") === null) return null;
  const known = boundScopeOf(connection) ?? filesChatBindScope(a, b, Date.now());
  if (known !== null) return known;
  return connection.boundScopeElided === true
    ? { kind: "workspace-root", relativePaths: [], connectedAtMs: Date.now() }
    : null;
}

/** True when `root` (after trailing-separator normalisation) is already in the scopes list. */
export function isRootConnected(current: readonly ChatConnectedScope[], root: string): boolean {
  const normRoot = normaliseRoot(root);
  return current.some((s) => s.root !== undefined && normaliseRoot(s.root) === normRoot);
}

export function isScopeConnected(
  current: readonly ChatConnectedScope[],
  scope: ChatConnectedScope,
): boolean {
  return current.some((candidate) => scopeMatches(candidate, scope));
}

interface FilesScopeOwnershipInput {
  readonly windows: readonly AppWindow[];
  readonly connections: readonly Connection[];
  readonly scope: ChatConnectedScope;
  readonly conversationId: string;
  readonly excludedConnectionId: string | undefined;
  readonly releasedConnections: ReadonlySet<string>;
  readonly acknowledgedScopes: ReadonlyMap<string, ChatConnectedScope>;
  readonly conversationForWindow: (windowId: string) => string | undefined;
}

function connectionScopeMatches(
  input: FilesScopeOwnershipInput,
  connection: Connection,
  a: AppWindow,
  b: AppWindow,
): boolean {
  const scope =
    input.acknowledgedScopes.get(`${connection.id}\u0000${input.conversationId}`) ??
    boundScopeOf(connection);
  if (scope !== null) return scopeMatches(scope, input.scope);
  if (isConnectedScopeFingerprint(connection.boundScopeFingerprint))
    return connection.boundScopeFingerprint === connectedScopeFingerprint(input.scope);
  const visible = filesChatBindScope(a, b, 0);
  return (
    connection.boundScopeElided !== true && visible !== null && scopeMatches(visible, input.scope)
  );
}

function isFilesScopeOwner(input: FilesScopeOwnershipInput, connection: Connection): boolean {
  const a = input.windows.find((window) => window.id === connection.a);
  const b = input.windows.find((window) => window.id === connection.b);
  if (a === undefined || b === undefined) return false;
  const chatWindowId = chatWindowIdInPair(a, b);
  if (chatWindowId === null || input.conversationForWindow(chatWindowId) !== input.conversationId)
    return false;
  return windowOfType(a, b, "files") !== null && connectionScopeMatches(input, connection, a, b);
}

export function hasOtherFilesScopeOwner(input: FilesScopeOwnershipInput): boolean {
  return input.connections.some((connection) => {
    if (
      connection.id === input.excludedConnectionId ||
      input.releasedConnections.has(connection.id)
    )
      return false;
    return isFilesScopeOwner(input, connection);
  });
}

/**
 * Release 0.2.0 — the combined per-chat source cap. "Up to 16 sources" is a TOTAL across
 * folder/file/repo scopes AND knowledge-connector scopes; the cap is the larger of the two
 * per-list limits so each list's own limit stays reachable. Mirrors validateTotalSourceCap
 * in keiko-server/src/store/chats.ts — keep both in sync.
 */
export function totalSourceCap(limits: {
  readonly maxConnectedSources: number;
  readonly maxLocalKnowledgeSources: number;
}): number {
  return Math.max(limits.maxConnectedSources, limits.maxLocalKnowledgeSources);
}

/**
 * Appends a new source to the current scopes list (de-duped by root, capped at
 * `maxScopes` — defaults to MAX_SCOPES). Returns null when the root is empty/not
 * absolute (caller should surface "browse/choose a folder first"). At the cap the
 * list is returned UNCHANGED (no silent eviction of the oldest source — the 17th
 * source must be prevented, not swapped in; callers surface the limit to the user).
 */
export function appendScope(
  current: readonly ChatConnectedScope[],
  root: string,
  now: number,
  maxScopes: number = MAX_SCOPES,
): readonly ChatConnectedScope[] | null {
  // Normalise trailing separators before any check so "/foo" and "/foo/" are treated identically.
  const normRoot = normaliseRoot(root);
  if (!isAbsoluteRoot(normRoot)) return null;
  if (current.some((s) => s.root !== undefined && normaliseRoot(s.root) === normRoot))
    return current;
  if (current.length >= maxScopes) return current;
  const next: ChatConnectedScope = {
    kind: "workspace-root",
    relativePaths: [],
    root: normRoot,
    connectedAtMs: now,
  };
  return [...current, next];
}

export function appendConnectedScope(
  current: readonly ChatConnectedScope[],
  scope: ChatConnectedScope,
  maxScopes: number = MAX_SCOPES,
): readonly ChatConnectedScope[] | null {
  if (scope.root === undefined) return null;
  const root = normaliseRoot(scope.root);
  if (!isAbsoluteRoot(root)) return null;
  const relativePaths = scope.relativePaths.map(normaliseRelativePath);
  const nextScope: ChatConnectedScope = {
    kind: scope.kind,
    relativePaths,
    root,
    connectedAtMs: scope.connectedAtMs,
  };
  if (current.some((candidate) => scopeMatches(candidate, nextScope))) return current;
  if (current.length >= maxScopes) return current;
  return [...current, nextScope];
}

/**
 * Removes the source with the given root from the scopes list. Returns an
 * empty array (not null) when the list becomes empty so callers can PATCH null.
 * Compares normalised roots (trailing separators folded) so a disconnect still
 * matches when bind-time and unbind-time spellings differ (e.g. "/foo" vs "/foo/").
 */
export function removeScope(
  current: readonly ChatConnectedScope[],
  root: string,
): readonly ChatConnectedScope[] {
  const normRoot = normaliseRoot(root);
  return current.filter((s) => s.root === undefined || normaliseRoot(s.root) !== normRoot);
}

export function removeConnectedScope(
  current: readonly ChatConnectedScope[],
  scope: ChatConnectedScope,
): readonly ChatConnectedScope[] {
  return current.filter((candidate) => !scopeMatches(candidate, scope));
}

/** Canonical reader: derive effective scopes from Chat fields. */
export function effectiveScopes(chat: {
  connectedScopes?: readonly ChatConnectedScope[] | undefined;
  connectedScope?: ChatConnectedScope | undefined;
}): readonly ChatConnectedScope[] {
  return chat.connectedScopes ?? (chat.connectedScope !== undefined ? [chat.connectedScope] : []);
}

// ─── M1 (#189 Slice 3) pure connector-scope helpers (exported for tests) ─────

/**
 * Canonical reader: derive effective local-knowledge scopes from Chat fields.
 * Prefers the plural `localKnowledgeScopes` list; falls back to a 1-element list
 * from the legacy singular `localKnowledgeScope` field.
 */
export function effectiveLocalKnowledgeScopes(chat: {
  localKnowledgeScopes?: readonly ChatLocalKnowledgeScope[] | undefined;
  localKnowledgeScope?: ChatLocalKnowledgeScope | undefined;
}): readonly ChatLocalKnowledgeScope[] {
  return (
    chat.localKnowledgeScopes ??
    (chat.localKnowledgeScope !== undefined ? [chat.localKnowledgeScope] : [])
  );
}

/** Stable de-dupe key for a local-knowledge scope. */
function lkScopeKey(scope: ChatLocalKnowledgeScope): string {
  return scope.kind === "capsule" ? `capsule:${scope.capsuleId}` : `set:${scope.capsuleSetId}`;
}

/** True when the connector scope (same capsule / capsule-set) is already in the list. */
export function isConnectorScopeConnected(
  current: readonly ChatLocalKnowledgeScope[],
  scope: ChatLocalKnowledgeScope,
): boolean {
  const key = lkScopeKey(scope);
  return current.some((s) => lkScopeKey(s) === key);
}

/**
 * Appends a connector scope to the list (de-duped by capsuleId / capsuleSetId, capped at
 * `max`). Returns the same list reference when the scope is already present. At the cap
 * the list is returned UNCHANGED (no silent eviction — callers surface the limit).
 */
export function appendConnectorScope(
  current: readonly ChatLocalKnowledgeScope[],
  scope: ChatLocalKnowledgeScope,
  max: number,
): readonly ChatLocalKnowledgeScope[] {
  const key = lkScopeKey(scope);
  if (current.some((s) => lkScopeKey(s) === key)) return current;
  if (current.length >= max) return current;
  return [...current, scope];
}

/**
 * Removes the connector scope identified by `key` (e.g. `"capsule:<id>"` or
 * `"set:<id>"`) from the list. Returns an empty array when the last scope is removed.
 */
export function removeConnectorScope(
  current: readonly ChatLocalKnowledgeScope[],
  key: string,
): readonly ChatLocalKnowledgeScope[] {
  return current.filter((s) => lkScopeKey(s) !== key);
}

/**
 * Reconstructs the connector scope from a Connection's bind-time snapshot fields.
 * Returns null when the edge carries no snapshot (pre-0.2.0 persisted edges).
 * `connectedAtMs: 0` is fine — unbind paths only match on kind + id.
 */
export function boundConnectorScopeOf(conn: {
  readonly boundConnectorKind?: Connection["boundConnectorKind"];
  readonly boundConnectorId?: string;
}): ChatConnectorSelection | null {
  if (typeof conn.boundConnectorId !== "string" || conn.boundConnectorId.length === 0) return null;
  if (isLiveConnectorKind(conn.boundConnectorKind))
    return { kind: conn.boundConnectorKind, podId: conn.boundConnectorId, connectedAtMs: 0 };
  if (conn.boundConnectorKind === "capsule") {
    return {
      kind: "capsule",
      capsuleId: conn.boundConnectorId as KnowledgeCapsuleId,
      connectedAtMs: 0,
    };
  }
  if (conn.boundConnectorKind === "capsule-set") {
    return {
      kind: "capsule-set",
      capsuleSetId: conn.boundConnectorId as CapsuleSetId,
      connectedAtMs: 0,
    };
  }
  return null;
}

export function boundGitChangeRelationshipIdOf(conn: {
  readonly boundGitChangeRelationshipId?: string;
}): string | null {
  const relationshipId = conn.boundGitChangeRelationshipId;
  return typeof relationshipId === "string" && relationshipId.length > 0 ? relationshipId : null;
}

function boundGitChangeRef(value: string | undefined): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function boundGitChangeComparisonOf(conn: {
  readonly id: string;
  readonly boundGitChangeBaseRef?: string;
  readonly boundGitChangeHeadRef?: string;
  readonly boundGitChangeRelationshipId?: string;
}): WorkspaceLinkedGitChangeComparison | null {
  const baseRef = boundGitChangeRef(conn.boundGitChangeBaseRef);
  const headRef = boundGitChangeRef(conn.boundGitChangeHeadRef);
  if (baseRef === null || headRef === null || baseRef === headRef) return null;
  return {
    connectionId: conn.id,
    baseRef,
    headRef,
    pending: boundGitChangeRelationshipIdOf(conn) === null,
  };
}

function cfgString(window: AppWindow, key: string): string | null {
  const value = window.cfg[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function gitChangeChatBind(a: AppWindow, b: AppWindow): GitChangeBindSelection | null {
  const git = windowOfType(a, b, "governedGit");
  const chatWin = windowOfType(a, b, "chat");
  if (git === null || chatWin === null) return null;
  const headRef = cfgString(git, "gitChangeHeadRef");
  const baseRef = cfgString(git, "gitChangeBaseRef");
  if (headRef === null || baseRef === null || headRef === baseRef) return null;
  return { baseRef, headRef };
}

function isGitChangeChatPair(a: AppWindow, b: AppWindow): boolean {
  return windowOfType(a, b, "governedGit") !== null && windowOfType(a, b, "chat") !== null;
}

/**
 * For a window pair, returns the connector scope extracted from the Connector
 * window's cfg when exactly one side is a `"connector"` window and the other
 * is a `"chat"` window; otherwise null.
 */
export function connectorChatBind(a: AppWindow, b: AppWindow): ChatConnectorSelection | null {
  const connector = windowOfType(a, b, "connector");
  const chatWin = windowOfType(a, b, "chat");
  if (connector === null || chatWin === null) return null;
  const kind = connector.cfg["selectedKind"];
  const id = connector.cfg["selectedId"];
  if (typeof kind !== "string" || typeof id !== "string") return null;
  const selectedId = id.trim();
  if (selectedId.length === 0) return null;
  if (isLiveConnectorKind(kind)) return { kind, podId: selectedId, connectedAtMs: Date.now() };
  if (kind === "capsule") {
    return {
      kind: "capsule",
      capsuleId: selectedId as KnowledgeCapsuleId,
      connectedAtMs: Date.now(),
    };
  }
  if (kind === "capsule-set") {
    return {
      kind: "capsule-set",
      capsuleSetId: selectedId as CapsuleSetId,
      connectedAtMs: Date.now(),
    };
  }
  return null;
}
