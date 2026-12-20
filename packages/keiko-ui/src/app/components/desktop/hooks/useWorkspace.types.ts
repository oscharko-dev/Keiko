import type { PointerEvent as ReactPointerEvent } from "react";
import type { SnapZone } from "../windows/connectionUtils";
import type { WindowType } from "../windows/WindowsRegistry";
import type { AppWindow, Connection, ConnectingState, SnapPrev, View } from "../windows/types";
import type { ChatConnectedScope, ChatGitChangeScope } from "@/lib/types";
import type {
  QualityIntelligenceFigmaSnapshotSource,
  QualityIntelligenceImageSource,
  WorkspaceUiSelectionState,
} from "@oscharko-dev/keiko-contracts";

export interface ViewportWorld {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface FilesWindowContext {
  readonly id: string;
  readonly root: string;
  readonly activeFilePath?: string;
}

export interface OpenEditorFileRequest {
  readonly root: string;
  readonly path: string;
  /** An explicit source binding for a new Editor. Null follows the active task. */
  readonly rootBinding?: "coding-repository" | null;
  readonly lineStart?: number | undefined;
  readonly lineEnd?: number | undefined;
}

export interface ChatBindingTarget {
  readonly sourceWindowId?: string;
  readonly conversationId: string | undefined;
  readonly projectPath: string | undefined;
  readonly isCurrent: () => boolean;
}

export type FilesScopeBindReply = boolean | ChatConnectedScope;

export interface ChatUnbindTarget {
  readonly conversationId: string;
  readonly projectPath: string | undefined;
}

export type OpenEditorFileResult =
  | { readonly ok: true; readonly windowId: string }
  | { readonly ok: false; readonly message: string };

export interface WorkspaceLinkedGitChangeComparison {
  readonly connectionId: string;
  readonly baseRef: string;
  readonly headRef: string;
  readonly pending: boolean;
  // Repository identity: `connectionId` names the UI edge (`${fromId}~${toId}`), which is not
  // enough on its own — a chat can hold multiple Git-change scopes across DIFFERENT repositories
  // that happen to share the same base/head ref names. `remoteDigest` is the documented same-
  // repository key, so the confirmed/pending comparison filter must include it (review on #3506).
  // Optional because the projection precedes remote-digest hydration for some legacy edges.
  readonly remoteDigest?: string | undefined;
}

// Issue #2150 follow-up — copy/cut/paste report counts so the workspace can
// announce the outcome (ADR-0123 D5 requires skipped windows to carry a
// documented reason; a silent no-op is not one). `captured` is the number of
// windows the clipboard took (for cut: also closed); `skipped` is the number of
// selected windows that cannot be duplicated (singleton/keyed/minimized/
// maximized descriptors); `overflow` is the number of duplicable windows that
// only exceeded the clipboard's per-copy cap — a different reason that must not
// be announced as "not duplicable".
export interface WorkspaceClipboardCaptureResult {
  readonly captured: number;
  readonly skipped: number;
  readonly overflow: number;
}

// Cut removes windows, and a connected window only leaves once its scope and
// connector unbinds are accepted — a refusal deliberately keeps it open. The
// synchronous fields describe what went into the clipboard (known at once);
// `settled` resolves with what actually left the workspace, so the caller
// announces the real outcome instead of an optimistic one.
export interface WorkspaceClipboardCutResult extends WorkspaceClipboardCaptureResult {
  readonly settled: Promise<WorkspaceClipboardCaptureResult>;
}

export interface WorkspaceClipboardPasteResult {
  readonly pasted: number;
  readonly limitReached: boolean;
}

/** What a launcher click did to a tool window: open a new one, restore, raise, or minimize it, or nothing (blocked by the window limit or an unmeasured workspace). */
export type ToolToggleOutcome = "open" | "restore" | "raise" | "minimize" | "blocked";

/** The frame a new window is about to get, for an opener that places the window itself. */
interface NewWindowFrame {
  readonly list: readonly AppWindow[];
  readonly vp: ViewportWorld;
  readonly w: number;
  readonly h: number;
}

/** Where an opener wants its new window. Null leaves it to the workspace's own placement. */
export type WindowPlacement = (
  frame: NewWindowFrame,
) => { readonly x: number; readonly y: number } | null;

export interface WorkspaceApi {
  readonly toggleLayoutLock: () => void;
  /** `place` applies to a window that is newly opened, never to one that is focused instead. */
  readonly add: (
    type: WindowType,
    cfg?: AppWindow["cfg"],
    place?: WindowPlacement,
  ) => string | null;
  readonly openEditorFile: (request: OpenEditorFileRequest) => OpenEditorFileResult;
  readonly toggleTool: (type: WindowType) => ToolToggleOutcome;
  /** Explicit target state for undo/redo: open restores and raises, closed minimizes. */
  readonly setToolOpen: (type: WindowType, open: boolean) => void;
  /** Raises and focuses on primary activation; also selects when layout is unlocked. */
  readonly activateWindow: (id: string) => void;
  /** Raises and focuses without changing an intentional workspace selection. */
  readonly focus: (id: string) => void;
  readonly currentWindowStack?: (() => readonly string[]) | undefined;
  readonly currentSelection: () => WorkspaceUiSelectionState;
  readonly replaceSelection: (windowIds: readonly string[]) => void;
  readonly toggleWindowSelection: (windowId: string) => void;
  readonly clearSelection: () => void;
  readonly moveSelectedWindowsBy: (
    dx: number,
    dy: number,
  ) => { readonly dx: number; readonly dy: number };
  readonly copySelectedWindows: () => WorkspaceClipboardCaptureResult;
  readonly cutSelectedWindows: () => WorkspaceClipboardCutResult;
  readonly pasteCopiedWindows: () => WorkspaceClipboardPasteResult;
  readonly close: (id: string) => void;
  /**
   * Closes like `close` and resolves whether the window left the workspace: `false` when a draft
   * guard, a refused connection teardown or a close already in flight kept it open.
   */
  readonly closeSettled: (id: string) => Promise<boolean>;
  readonly minimize: (id: string) => void;
  readonly restore: (id: string) => void;
  readonly maximize: (id: string) => void;
  readonly update: (id: string, patch: Partial<AppWindow>) => void;
  /** Merges content into the current window only if its live config still admits the update. */
  readonly updateCfgIf?: (
    id: string,
    patch: AppWindow["cfg"],
    accepts?: (current: AppWindow["cfg"]) => boolean,
  ) => void;
  readonly setSnap: (zone: SnapZone | null) => void;
  readonly commitSnap: (id: string) => void;
  readonly tileAll: () => void;
  readonly splitFront: () => void;
  readonly cascade: () => void;
  readonly startConnect: (fromId: string, e: ReactPointerEvent<Element>) => void;
  readonly confirmConnect: (toId: string, e: ReactPointerEvent<Element>) => void;
  readonly cancelConnect: () => boolean;
  readonly removeConn: (connId: string, options?: { readonly unbind?: boolean }) => void;
  readonly updateConnBoundScope: (
    connId: string,
    scope: ChatConnectedScope,
    requestedScope?: ChatConnectedScope,
  ) => void;
  readonly updateConnGitChangeScope?:
    ((connId: string, scope: ChatGitChangeScope) => void) | undefined;
  readonly connect: (a: string, b: string) => void;
  readonly linkedFilesRoot: (id: string) => string | null;
  readonly linkedFilesContext: (id: string) => FilesWindowContext | null;
  readonly linkedAllFilesRoots: (id: string) => readonly string[];
  readonly linkedConnectorCapsuleIds: (id: string) => readonly string[];
  readonly linkedConnectorCapsuleSetIds: (id: string) => readonly string[];
  /** Epic #750 #756 — snapshot run ids from connected Figma Snapshot windows. */
  readonly linkedFigmaSnapshotRunIds: (id: string) => readonly string[];
  /** Figma Snapshot sources, optionally scoped to selected screen ids. */
  readonly linkedFigmaSnapshotSources?:
    ((id: string) => readonly QualityIntelligenceFigmaSnapshotSource[]) | undefined;
  /** Image-only sources from connected Figma Image windows. */
  readonly linkedImageSources?:
    ((id: string) => readonly QualityIntelligenceImageSource[]) | undefined;
  /** Git-change comparison projected from a Git↔Chat workspace connector edge. */
  readonly linkedGitChangeComparisons?:
    ((id: string) => readonly WorkspaceLinkedGitChangeComparison[]) | undefined;
  /**
   * Live snapshot of the pan/zoom view, read through a ref so window children can
   * compute drag/resize geometry at gesture-start WITHOUT taking `view` as a prop
   * (which changes identity every rAF pan/zoom frame and would defeat memoization
   * of WindowFrame). Mirrors the existing `rect()` accessor (issue #1580).
   */
  readonly currentView: () => View;
  readonly zoomTo: (z: number) => void;
  readonly fitView: () => void;
  readonly resetView: () => void;
  readonly panBy: (dx: number, dy: number) => void;
  readonly rect: () => DOMRect | null;
}

export type ConnectionOutcome =
  | { readonly kind: "connected"; readonly fromId: string; readonly toId: string }
  | { readonly kind: "pending" }
  | { readonly kind: "cancelled" }
  | { readonly kind: "not-connected" }
  | { readonly kind: "rejected" };

export interface UseWorkspaceResult {
  readonly connectionOutcome?: ConnectionOutcome | undefined;
  readonly layoutLocked: boolean;
  readonly wins: AppWindow[] | null;
  readonly winsById: ReadonlyMap<string, AppWindow>;
  readonly snapPrev: SnapPrev | null;
  readonly palOpen: boolean;
  readonly setPalOpen: (open: boolean) => void;
  readonly conns: Connection[];
  readonly connecting: ConnectingState | null;
  readonly selection: WorkspaceUiSelectionState;
  readonly view: View;
  readonly api: WorkspaceApi;
}
