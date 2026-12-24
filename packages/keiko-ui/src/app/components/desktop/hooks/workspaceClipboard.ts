"use client";

import { WIN_TYPES, type WindowType } from "../windows/WindowsRegistry";
import { isWindowTypeOffered } from "../windows/interfaceOffer";
import type { AppWindow, WindowCfgValue } from "../windows/types";
import { clampWorkspaceGroupOrigin } from "../windowRecovery";
import type { ViewportWorld } from "./useWorkspace.types";
import { sanitizePersistedWindows } from "./workspace-persistence";
import { DEFAULT_PARALLEL_SESSION_LIMIT } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";

const WORKSPACE_CLIPBOARD_KIND = "keiko.workspace.windows";
const WORKSPACE_CLIPBOARD_VERSION = 1;
const MAX_CLIPBOARD_WINDOWS = 32;
export const WORKSPACE_CLIPBOARD_PASTE_OFFSET_PX = 32;

// A clipboard copied by an older Keiko may mix retired windows and windows the current release
// still supports. Ignore only the retired descriptors. Invalid or unrecognised data keeps the
// existing rejection behaviour.
const RETIRED_CLIPBOARD_WINDOW_TYPES: ReadonlySet<unknown> = new Set([
  "terminal",
  "runtime",
  "review",
  "project",
  "plugins",
  "browser",
  "commands",
  "containerStatus",
  "governedMerge",
  "automations",
  "mobile",
  "notifications",
  "resources",
]);

interface WorkspaceClipboardWindowDescriptor {
  readonly type: WindowType;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly cfg: Record<string, WindowCfgValue>;
  readonly zoom?: number;
}

interface WorkspaceClipboardPayload {
  readonly kind: typeof WORKSPACE_CLIPBOARD_KIND;
  readonly version: typeof WORKSPACE_CLIPBOARD_VERSION;
  readonly windows: readonly WorkspaceClipboardWindowDescriptor[];
}

export interface DuplicateWorkspaceClipboardArgs {
  readonly wins: readonly AppWindow[];
  readonly payload: string;
  readonly viewport: ViewportWorld;
  readonly zStart: number;
  readonly nowMs: number;
  readonly pasteOffsetPx: number;
  /** The live parallel-session limit; a paste never opens a limited type past it (2026-12-12). */
  readonly parallelSessionLimit?: number;
  /** Windows the canvas may still hold: the persisted cap less the parked Chats (required). */
  readonly windowCapacity: number;
}

export interface DuplicateWorkspaceClipboardResult {
  readonly limitReached: boolean;
  /** A limited type (Chat) the paste left out because its parallel-session limit is reached. */
  readonly typeLimitReached?: WindowType;
  readonly wins: readonly AppWindow[];
  readonly pastedWindowIds: readonly string[];
  readonly nextZ: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasWindowType(value: unknown): value is WindowType {
  return typeof value === "string" && Object.hasOwn(WIN_TYPES, value);
}

function isWorkspaceClipboardTypeEligible(type: WindowType): boolean {
  if (WIN_TYPES[type].singleton === true) return false;
  return type !== "qiRun" && isWindowTypeOffered(type);
}

function contentFreeCfgRecord(value: unknown): Record<string, WindowCfgValue> | null {
  if (!isRecord(value)) return null;
  return Object.keys(value).length === 0 ? {} : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function descriptorFromRecord(value: unknown): WorkspaceClipboardWindowDescriptor | null {
  if (!isRecord(value) || !hasWindowType(value["type"])) return null;
  const x = finiteNumber(value["x"]);
  const y = finiteNumber(value["y"]);
  const w = finiteNumber(value["w"]);
  const h = finiteNumber(value["h"]);
  const cfg = contentFreeCfgRecord(value["cfg"]);
  const zoom = value["zoom"] === undefined ? undefined : finiteNumber(value["zoom"]);
  if (x === null || y === null || w === null || h === null || cfg === null) return null;
  if (w <= 0 || h <= 0 || zoom === null) return null;
  if (!isWorkspaceClipboardTypeEligible(value["type"])) return null;
  return {
    type: value["type"],
    x,
    y,
    w,
    h,
    cfg,
    ...(zoom !== undefined ? { zoom } : {}),
  };
}

function parseWorkspaceClipboardPayload(
  raw: string,
): readonly WorkspaceClipboardWindowDescriptor[] {
  if (raw.length === 0 || raw.length > 512_000) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!isRecord(parsed)) return [];
  if (
    parsed["kind"] !== WORKSPACE_CLIPBOARD_KIND ||
    parsed["version"] !== WORKSPACE_CLIPBOARD_VERSION ||
    !Array.isArray(parsed["windows"]) ||
    parsed["windows"].length === 0 ||
    parsed["windows"].length > MAX_CLIPBOARD_WINDOWS
  ) {
    return [];
  }
  const descriptors: WorkspaceClipboardWindowDescriptor[] = [];
  for (const rawWindow of parsed["windows"]) {
    if (isRecord(rawWindow) && RETIRED_CLIPBOARD_WINDOW_TYPES.has(rawWindow["type"])) continue;
    const descriptor = descriptorFromRecord(rawWindow);
    if (descriptor === null) return [];
    descriptors.push(descriptor);
  }
  return descriptors;
}

function selectableClipboardWindows(
  wins: readonly AppWindow[],
  selectedWindowIds: readonly string[],
): readonly AppWindow[] {
  const selected = new Set(selectedWindowIds);
  return wins.filter((win) => selected.has(win.id) && win.minimized !== true && win.max !== true);
}

function isKeyedWindowDescriptor(win: AppWindow): boolean {
  if (win.type === "chat") return typeof win.cfg["chatId"] === "string";
  return win.type === "qiRun";
}

function isWorkspaceClipboardWindowEligible(win: AppWindow): boolean {
  return isWorkspaceClipboardTypeEligible(win.type) && !isKeyedWindowDescriptor(win);
}

function descriptorFromWindow(win: AppWindow): WorkspaceClipboardWindowDescriptor | null {
  if (!isWorkspaceClipboardWindowEligible(win)) return null;
  return {
    type: win.type,
    x: win.x,
    y: win.y,
    w: win.w,
    h: win.h,
    cfg: {},
    ...(typeof win.zoom === "number" && Number.isFinite(win.zoom) ? { zoom: win.zoom } : {}),
  };
}

// Issue #2150 follow-up — the payload builder reports WHAT it captured and WHY
// the rest fell away, so the caller can announce the outcome instead of
// silently no-oping, and cut can close exactly the windows the clipboard
// captured. The two reasons are counted separately on purpose: a window the
// clipboard CANNOT duplicate (singleton/keyed/minimized/maximized) and one that
// merely did not fit the MAX_CLIPBOARD_WINDOWS cap need different wording —
// reporting an over-cap window as "not duplicable" states something false.
export interface WorkspaceClipboardBuildResult {
  readonly payload: string | null;
  readonly capturedWindowIds: readonly string[];
  readonly skippedCount: number;
  readonly overflowCount: number;
}

export function buildWorkspaceClipboardPayload(
  wins: readonly AppWindow[],
  selectedWindowIds: readonly string[],
): WorkspaceClipboardBuildResult {
  const selectedSet = new Set(selectedWindowIds);
  const selectedCount = wins.filter((win) => selectedSet.has(win.id)).length;
  const selected = selectableClipboardWindows(wins, selectedWindowIds);
  const eligible = sanitizePersistedWindows(selected)
    .filter(isWorkspaceClipboardWindowEligible)
    .sort((a, b) => a.z - b.z);
  const descriptors: WorkspaceClipboardWindowDescriptor[] = [];
  const capturedWindowIds: string[] = [];
  for (const win of eligible.slice(0, MAX_CLIPBOARD_WINDOWS)) {
    const descriptor = descriptorFromWindow(win);
    if (descriptor !== null) {
      descriptors.push(descriptor);
      capturedWindowIds.push(win.id);
    }
  }
  const overflowCount = Math.max(0, eligible.length - MAX_CLIPBOARD_WINDOWS);
  const skippedCount = Math.max(0, selectedCount - eligible.length);
  if (descriptors.length === 0) {
    return { payload: null, capturedWindowIds: [], skippedCount, overflowCount };
  }
  const payload = JSON.stringify({
    kind: WORKSPACE_CLIPBOARD_KIND,
    version: WORKSPACE_CLIPBOARD_VERSION,
    windows: descriptors,
  } satisfies WorkspaceClipboardPayload);
  return { payload, capturedWindowIds, skippedCount, overflowCount };
}

function nextDuplicateId(
  type: WindowType,
  existingIds: Set<string>,
  nowMs: number,
  index: number,
): string {
  const base = `${type}-copy-${nowMs.toString(36)}-${index.toString(36)}`;
  if (!existingIds.has(base)) {
    existingIds.add(base);
    return base;
  }
  let suffix = 1;
  while (existingIds.has(`${base}-${suffix.toString(36)}`)) suffix += 1;
  const id = `${base}-${suffix.toString(36)}`;
  existingIds.add(id);
  return id;
}

function pastedBounds(wins: readonly AppWindow[]): {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
} {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const win of wins) {
    minX = Math.min(minX, win.x);
    minY = Math.min(minY, win.y);
    maxX = Math.max(maxX, win.x + win.w);
    maxY = Math.max(maxY, win.y + win.h);
  }
  return { minX, minY, maxX, maxY };
}

function clampPastedWindows(
  wins: readonly AppWindow[],
  viewport: ViewportWorld,
): readonly AppWindow[] {
  const bounds = pastedBounds(wins);
  const clamped = clampWorkspaceGroupOrigin(bounds, viewport);
  const targetX = clamped.x;
  const targetY = clamped.y;
  const dx = targetX - bounds.minX;
  const dy = targetY - bounds.minY;
  if (dx === 0 && dy === 0) return wins;
  return wins.map((win) => ({ ...win, x: win.x + dx, y: win.y + dy }));
}

// The windows a paste or a cut restore may open: limited types only up to their remaining room,
// then the workspace-wide capacity. Order is kept, so what is refused can stay where it was.
export function admitWorkspaceWindows<T extends { readonly type: WindowType }>(
  wins: readonly AppWindow[],
  candidates: readonly T[],
  parallelSessionLimit: number,
  windowCapacity: number,
): {
  readonly admitted: readonly T[];
  readonly typeLimitReached?: WindowType;
} {
  const open = new Map<WindowType, number>();
  for (const win of wins) open.set(win.type, (open.get(win.type) ?? 0) + 1);
  let typeLimitReached: WindowType | undefined;
  const withinTypeLimit = candidates.filter((candidate) => {
    if (WIN_TYPES[candidate.type].parallelLimited !== true) return true;
    const count = open.get(candidate.type) ?? 0;
    if (count >= parallelSessionLimit) {
      typeLimitReached ??= candidate.type;
      return false;
    }
    open.set(candidate.type, count + 1);
    return true;
  });
  // The canvas holds at most `windowCapacity` windows: the persisted cap less the parked Chats,
  // which the same persisted layout still carries (workspaceParking.ts).
  const admitted = withinTypeLimit.slice(0, Math.max(0, windowCapacity - wins.length));
  return typeLimitReached === undefined ? { admitted } : { admitted, typeLimitReached };
}

// The windows of an already open layout (a restored or synced snapshot, or a lowered limit) that
// exceed the parallel-session limit of their type: the most recent (highest z) stay, the rest are
// returned in layout order. A Coding Workbench is bound to its slot, which the server refuses above
// the limit with its own in-place notice, so only slot-free types are counted here.
export function windowsOverParallelLimit(
  wins: readonly AppWindow[],
  parallelSessionLimit: number,
): { readonly excess: readonly AppWindow[]; readonly typeLimitReached?: WindowType } {
  const byRecency = wins
    .filter((win) => WIN_TYPES[win.type].parallelLimited === true && win.type !== "coding")
    .sort((a, b) => b.z - a.z);
  const open = new Map<WindowType, number>();
  const over = new Set<string>();
  let typeLimitReached: WindowType | undefined;
  for (const win of byRecency) {
    const count = open.get(win.type) ?? 0;
    open.set(win.type, count + 1);
    if (count < parallelSessionLimit) continue;
    over.add(win.id);
    typeLimitReached ??= win.type;
  }
  const excess = wins.filter((win) => over.has(win.id));
  return typeLimitReached === undefined ? { excess } : { excess, typeLimitReached };
}

export function duplicateWorkspaceClipboardWindows({
  wins,
  payload,
  viewport,
  zStart,
  nowMs,
  pasteOffsetPx,
  parallelSessionLimit = DEFAULT_PARALLEL_SESSION_LIMIT,
  windowCapacity,
}: DuplicateWorkspaceClipboardArgs): DuplicateWorkspaceClipboardResult | null {
  const descriptors = parseWorkspaceClipboardPayload(payload);
  if (descriptors.length === 0 || !Number.isFinite(pasteOffsetPx)) return null;
  const admission = admitWorkspaceWindows(wins, descriptors, parallelSessionLimit, windowCapacity);
  const acceptedDescriptors = admission.admitted;
  const typeLimit =
    admission.typeLimitReached === undefined
      ? {}
      : { typeLimitReached: admission.typeLimitReached };
  const limitReached = acceptedDescriptors.length < descriptors.length;
  if (acceptedDescriptors.length === 0) {
    return { limitReached, ...typeLimit, wins, pastedWindowIds: [], nextZ: zStart };
  }
  const existingIds = new Set(wins.map((win) => win.id));
  let z = zStart;
  const duplicated = acceptedDescriptors.map((descriptor, index) => {
    const def = WIN_TYPES[descriptor.type];
    const win: AppWindow = {
      id: nextDuplicateId(descriptor.type, existingIds, nowMs, index),
      type: descriptor.type,
      x: descriptor.x + pasteOffsetPx,
      y: descriptor.y + pasteOffsetPx,
      w: Math.max(descriptor.w, def.min.w),
      h: Math.max(descriptor.h, def.min.h),
      z: ++z,
      cfg: descriptor.cfg,
      max: false,
      zoom: descriptor.zoom ?? 1,
    };
    return win;
  });
  const clamped = clampPastedWindows(duplicated, viewport);
  return {
    limitReached,
    ...typeLimit,
    wins: [...wins, ...clamped],
    pastedWindowIds: clamped.map((win) => win.id),
    nextZ: z,
  };
}
