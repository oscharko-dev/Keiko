import type { LocalKnowledgeConnectorKind } from "@/app/local-knowledge/connector-drag";
import type { WindowType } from "./WindowsRegistry";
import type { SelectedScopeKind } from "@/lib/types";

export type WindowCfgValue = string | number | boolean | readonly string[] | undefined;

export interface AppWindow {
  readonly id: string;
  readonly type: WindowType;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly z: number;
  readonly cfg: Record<string, WindowCfgValue>;
  readonly max: boolean;
  readonly minimized?: boolean;
  /**
   * Set only in the persisted layout: a Chat over the parallel-session limit that waits off the
   * canvas until the limit leaves room again (see hooks/workspaceParking.ts).
   */
  readonly parked?: boolean;
  readonly prev?: {
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
  };
  readonly zoom?: number;
  /**
   * Set only in the stored layout: the canvas size this frame was placed on. The shown frame is
   * derived from it for the current canvas (see hooks/workspaceArrangement.ts).
   */
  readonly canvas?: CanvasSize;
}

export interface Connection {
  readonly id: string;
  readonly a: string;
  readonly b: string;
  // Release 0.2.0 — bind-time snapshot of what a Files↔Chat / Connector↔Chat edge bound.
  // Unbind paths must use these instead of re-deriving from the window's CURRENT cfg: the
  // user may have navigated the Files window elsewhere or re-selected another capsule since,
  // and the re-derived value would unbind the wrong source. Absent on non-binding edges and
  // on edges persisted before 0.2.0 (callers fall back to cfg-derivation).
  readonly boundChatWindowId?: string;
  readonly boundRoot?: string;
  readonly boundScopeKind?: SelectedScopeKind;
  readonly boundRelativePath?: string;
  readonly boundScopeElided?: true;
  readonly boundScopeFingerprint?: string | undefined;
  readonly boundConnectorKind?: LocalKnowledgeConnectorKind;
  readonly boundConnectorId?: string;
  readonly boundGitChangeBaseRef?: string;
  readonly boundGitChangeHeadRef?: string;
  readonly boundGitChangeRelationshipId?: string;
}

export interface View {
  readonly zoom: number;
  readonly x: number;
  readonly y: number;
}

export interface SnapPrev {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** The size of the canvas a window frame was placed on; see hooks/workspaceArrangement.ts. */
export interface CanvasSize {
  readonly w: number;
  readonly h: number;
}

export type ConnState = "valid" | "invalid" | "source" | null;

export interface ConnectingState {
  readonly from: string;
  readonly x: number;
  readonly y: number;
}
