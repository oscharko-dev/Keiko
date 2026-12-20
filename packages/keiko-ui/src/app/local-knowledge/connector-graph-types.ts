// Issue #197 — shared types for the connector graph surface.

import type {
  KnowledgeCapsuleId,
  CapsuleLifecycleState,
  CapsuleSetId,
} from "@oscharko-dev/keiko-contracts";
import type {
  fetchCapsules,
  fetchCapsuleSets,
  createCapsule,
  startIndexing,
  cancelIndexing,
  resumeCapsuleLargeDocuments,
  disconnectCapsule,
  deleteCapsule,
  deleteCapsuleSet,
  CapsuleListEntry,
  CapsuleSetListEntry,
} from "@/lib/local-knowledge-api";
import type { LocalKnowledgeMessageKey } from "./local-knowledge-i18n";
export type { CapsuleActionResponse } from "@/lib/local-knowledge-api";

export type { CapsuleListEntry, CapsuleSetListEntry };

export type LoadStatus = "loading" | "ready" | "error";

// Which row action is in flight — lets the row button show "Indexing…" /
// "Cancelling…" / "Disconnecting…" like the detail page (uiux-fix F048, C233).
export type RowActionKind = "index" | "cancel" | "disconnect" | "delete";

export interface ConnectorGraphProps {
  readonly fetchCapsulesImpl?: typeof fetchCapsules;
  readonly fetchCapsuleSetsImpl?: typeof fetchCapsuleSets;
  readonly createCapsuleImpl?: typeof createCapsule;
  readonly startIndexingImpl?: typeof startIndexing;
  readonly cancelIndexingImpl?: typeof cancelIndexing;
  readonly resumeCapsuleImpl?: typeof resumeCapsuleLargeDocuments;
  readonly disconnectCapsuleImpl?: typeof disconnectCapsule;
  readonly deleteCapsuleImpl?: typeof deleteCapsule;
  readonly deleteCapsuleSetImpl?: typeof deleteCapsuleSet;
  readonly showBackToWorkspace?: boolean;
  readonly onOpenCapsule?: (id: KnowledgeCapsuleId) => void;
  /** Opens Settings › Models from a pod page's "activate a search model" hint. */
  readonly onOpenModelSettings?: () => void;
}

export interface ConnectorGraphState {
  readonly capsules: readonly CapsuleListEntry[];
  readonly capsuleSets: readonly CapsuleSetListEntry[];
  readonly loadStatus: LoadStatus;
  readonly loadError: string | null;
  readonly actionBusy: KnowledgeCapsuleId | null;
  readonly actionKind: RowActionKind | null;
  readonly actionError: string | null;
  readonly creating: boolean;
  readonly createError: string | null;
  readonly reload: () => void;
  readonly clearCreateError: () => void;
  readonly clearActionError: () => void;
  readonly handleStartIndexing: (id: KnowledgeCapsuleId) => void;
  readonly handleCancelIndexing: (id: KnowledgeCapsuleId) => void;
  /** Continue: a run Keiko stopped by being closed, by its resume id; a paused pod, anew. */
  readonly handleContinue: (id: KnowledgeCapsuleId, resumeJobId: string | undefined) => void;
  readonly handleDisconnect: (id: KnowledgeCapsuleId) => void;
  readonly handleDeleteCapsule: (id: KnowledgeCapsuleId) => void;
  readonly handleOpenHealth: (id: KnowledgeCapsuleId) => void;
  readonly handleCreateCapsule: (name: string) => Promise<KnowledgeCapsuleId>;
  readonly capsuleSetActionBusy: CapsuleSetId | null;
  readonly capsuleSetActionError: string | null;
  readonly clearCapsuleSetActionError: () => void;
  readonly handleDeleteCapsuleSet: (id: CapsuleSetId) => void;
}

// Catalog keys of the lifecycle badges, translated where they render.
export const STATUS_LABEL_KEYS: Record<CapsuleLifecycleState, LocalKnowledgeMessageKey> = {
  draft: "localKnowledge.state.draft",
  indexing: "localKnowledge.state.indexing",
  ready: "localKnowledge.state.ready",
  stale: "localKnowledge.state.stale",
  deleting: "localKnowledge.state.deleting",
  error: "localKnowledge.state.error",
};
