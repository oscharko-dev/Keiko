// Issue #197 — shared types for the connector graph surface.

import type { RunNamedState } from "./failure-cause";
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
import type { ActionFailure } from "./format-error";
import type { LocalKnowledgeMessageKey } from "./local-knowledge-i18n";
import type { PodSyncs } from "./pod-sync";
export type { CapsuleActionResponse } from "@/lib/local-knowledge-api";

export type { CapsuleListEntry, CapsuleSetListEntry };

export type LoadStatus = "loading" | "ready" | "error";

// Which row action is in flight — lets the row button show "Indexing…" /
// "Cancelling…" / "Disconnecting…" like the detail page (uiux-fix F048, C233).
export type RowActionKind = "index" | "cancel" | "disconnect" | "delete";

/** The pod page a host keeps open for the window, so that it outlives the mounted view. */
export interface OpenPodBinding {
  readonly id: KnowledgeCapsuleId | null;
  readonly onChange: (id: KnowledgeCapsuleId | null) => void;
}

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
  /** Without it the open pod page lives only as long as this view is mounted. */
  readonly openPod?: OpenPodBinding | undefined;
  /** Opens Settings › Models from a pod page's "activate a search model" hint. */
  readonly onOpenModelSettings?: () => void;
}

export interface ConnectorGraphState {
  readonly capsules: readonly CapsuleListEntry[];
  readonly capsuleSets: readonly CapsuleSetListEntry[];
  readonly loadStatus: LoadStatus;
  readonly loadError: string | null;
  readonly pendingActions: ReadonlyMap<KnowledgeCapsuleId, RowActionKind>;
  /** Pods whose interrupted run was asked to go on and that the list does not show running yet. */
  readonly continuing: ReadonlySet<KnowledgeCapsuleId>;
  readonly actionErrors: ReadonlyMap<KnowledgeCapsuleId, ActionFailure>;
  readonly creating: boolean;
  readonly createError: string | null;
  readonly reload: () => void;
  readonly clearCreateError: () => void;
  readonly clearActionError: (id: KnowledgeCapsuleId) => void;
  readonly handleStartIndexing: (id: KnowledgeCapsuleId) => void;
  readonly handleCancelIndexing: (id: KnowledgeCapsuleId) => void;
  /** Continue: a run Keiko stopped by being closed, by its resume id; a paused pod, anew. */
  readonly handleContinue: (id: KnowledgeCapsuleId, resumeJobId: string | undefined) => void;
  /** The syncs of pods that only Jira or Confluence fills. */
  readonly syncs: PodSyncs;
  readonly handleDisconnect: (id: KnowledgeCapsuleId) => void;
  readonly handleDeleteCapsule: (id: KnowledgeCapsuleId) => void;
  readonly handleOpenHealth: (id: KnowledgeCapsuleId) => void;
  readonly handleCreateCapsule: (name: string) => Promise<KnowledgeCapsuleId>;
  readonly capsuleSetActionBusy: ReadonlySet<CapsuleSetId>;
  readonly capsuleSetActionErrors: ReadonlyMap<CapsuleSetId, string>;
  readonly clearCapsuleSetActionError: (id: CapsuleSetId) => void;
  readonly handleDeleteCapsuleSet: (id: CapsuleSetId) => void;
}

// Catalog keys of the lifecycle badges, translated where they render.
export const STATUS_LABEL_KEYS: Record<
  CapsuleLifecycleState | RunNamedState,
  LocalKnowledgeMessageKey
> = {
  interrupted: "localKnowledge.pod.state.interrupted",
  paused: "localKnowledge.pod.state.paused",
  draft: "localKnowledge.state.draft",
  indexing: "localKnowledge.state.indexing",
  ready: "localKnowledge.state.ready",
  stale: "localKnowledge.state.stale",
  deleting: "localKnowledge.state.deleting",
  error: "localKnowledge.state.error",
};
