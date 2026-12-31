// The one state a Knowledge Pod row shows, computed once from the pod's lifecycle and health
// (design-system/knowledge-pods.html#states). Every row reads it; nothing else decides a row's word,
// level, glyph or next step. Red is reserved for a real failure ("Red only for real errors",
// 2026-12-18): a pod that must be processed again is amber, an empty pod is a calm hint.

import type { LocalKnowledgeCapsuleRunSummary } from "@oscharko-dev/keiko-contracts";
import type { CapsuleListEntry, CapsuleSetListEntry } from "./connector-graph-types";
import { onEarlierSearchModel, stoppedByChangedModel } from "./failure-cause";
import type { LocalKnowledgeMessageKey } from "./local-knowledge-i18n";

export type PodRowTone = "ok" | "run" | "warn" | "danger" | "hint";
export type PodRowGlyph = "success" | "clock" | "alert" | "error" | "folder" | "key" | "pause";
export type PodNextStep =
  | "add-documents"
  | "pause"
  | "process-now"
  | "retry"
  | "use-in-chat"
  | "continue"
  | "show"
  | "sync";

export type PodRowStateKind =
  | "empty"
  | "processing"
  | "ready"
  | "needs-processing"
  | "failed"
  | "deleting"
  | "paused"
  | "interrupted"
  | "partly-read";

export interface PodRowState {
  readonly kind: PodRowStateKind;
  readonly tone: PodRowTone;
  readonly glyph: PodRowGlyph;
  readonly labelKey: LocalKnowledgeMessageKey;
  /** The one action the row offers; absent while nothing can be done (deleting). */
  readonly next: PodNextStep | undefined;
}

const STATES: Readonly<Record<PodRowStateKind, PodRowState>> = {
  empty: {
    kind: "empty",
    tone: "hint",
    glyph: "folder",
    labelKey: "localKnowledge.pod.state.empty",
    next: "add-documents",
  },
  processing: {
    kind: "processing",
    tone: "run",
    glyph: "clock",
    labelKey: "localKnowledge.pod.state.processing",
    next: "pause",
  },
  ready: {
    kind: "ready",
    tone: "ok",
    glyph: "success",
    labelKey: "localKnowledge.pod.state.ready",
    next: "use-in-chat",
  },
  "needs-processing": {
    kind: "needs-processing",
    tone: "warn",
    glyph: "alert",
    labelKey: "localKnowledge.pod.state.needsProcessing",
    next: "process-now",
  },
  failed: {
    kind: "failed",
    tone: "danger",
    glyph: "error",
    labelKey: "localKnowledge.pod.state.failed",
    next: "retry",
  },
  // A person paused it: neutral, it keeps its place and goes on with Continue.
  paused: {
    kind: "paused",
    tone: "hint",
    glyph: "pause",
    labelKey: "localKnowledge.pod.state.paused",
    next: "continue",
  },
  // Keiko was closed mid-run: amber, because the person has a step, never red.
  interrupted: {
    kind: "interrupted",
    tone: "warn",
    glyph: "alert",
    labelKey: "localKnowledge.pod.state.interrupted",
    next: "continue",
  },
  // Some documents could not be read; the rest answers.
  "partly-read": {
    kind: "partly-read",
    tone: "warn",
    glyph: "alert",
    labelKey: "localKnowledge.pod.state.partlyRead",
    next: "show",
  },
  deleting: {
    kind: "deleting",
    tone: "hint",
    glyph: "clock",
    labelKey: "localKnowledge.state.deleting",
    next: undefined,
  },
};

/** The steps that start a run over the pod's own folder or files. */
const DOCUMENT_RUN_STEPS: ReadonlySet<PodNextStep | undefined> = new Set<PodNextStep>([
  "process-now",
  "retry",
  "continue",
]);

/**
 * A pod that only a sync fills has no folder to read: such a run ends in an error whatever state it
 * starts from. The state keeps its word and level; its step is the sync, which reads the items again.
 */
function stateFor(kind: PodRowStateKind, connectorAuthRef: string | undefined): PodRowState {
  const state = STATES[kind];
  return connectorAuthRef !== undefined &&
    (state.next === "add-documents" || DOCUMENT_RUN_STEPS.has(state.next))
    ? { ...state, next: "sync" }
    : state;
}

/** A changed search model means the pod refuses questions until it is processed again. */
function searchModelChanged(capsule: CapsuleListEntry): boolean {
  const code = capsule.knowledgePod?.guidance?.code;
  return (
    onEarlierSearchModel(capsule) || code === "embedding-mismatch" || code === "reindex-recommended"
  );
}

/** What the state is computed from; the overview row and the pod page both pass it. */
export interface PodStateInput {
  readonly lifecycleState: CapsuleListEntry["lifecycleState"];
  readonly sourceCount: number;
  readonly documentCount?: number | undefined;
  /** The central search model is no longer the one the pod was processed with. */
  readonly searchModelChanged: boolean;
  /** The current failed documents; old list responses only report the run count. */
  readonly failedDocuments?: number | undefined;
  /** The pod's newest run, as the server projects it; absent before the first run. */
  readonly latestRun?: LocalKnowledgeCapsuleRunSummary | undefined;
  /** The connection of a pod that only a sync fills. */
  readonly connectorAuthRef?: string | undefined;
}

/** Restart recovery either retains an interrupted job for resume or records its closed reason. */
export function runWasInterrupted(
  run:
    | {
        readonly status: LocalKnowledgeCapsuleRunSummary["status"];
        readonly resumeJobId?: string | undefined;
        readonly lastErrorCode?: string | undefined;
      }
    | undefined,
): boolean {
  return (
    (run?.status === "running" && run.resumeJobId !== undefined) ||
    (run?.status === "failed" && run.lastErrorCode === "INDEXING_INTERRUPTED")
  );
}

function readyKind(input: PodStateInput): PodRowStateKind {
  if (input.searchModelChanged) return "needs-processing";
  const run = input.latestRun;
  const failedDocuments =
    input.failedDocuments ?? (run?.status === "succeeded" ? run.failedDocuments : 0);
  return failedDocuments > 0 ? "partly-read" : "ready";
}

/** The states only the newest run can tell apart from a failure; undefined when it names neither. */
function pausedOrErrorKind(input: PodStateInput): PodRowStateKind | undefined {
  // A pause a person chose is never a failure, even when nothing was searchable yet and the server
  // marked the pod as an error.
  if (input.latestRun?.status === "cancelled" && input.sourceCount > 0) return "paused";
  if (input.lifecycleState !== "error") return undefined;
  return stoppedByChangedModel(input.latestRun) ? "needs-processing" : "failed";
}

function podStateKind(input: PodStateInput): PodRowStateKind {
  const { lifecycleState } = input;
  if (lifecycleState === "indexing") {
    return runWasInterrupted(input.latestRun) ? "interrupted" : "processing";
  }
  if (lifecycleState === "deleting") return "deleting";
  if (input.sourceCount > 0 && runWasInterrupted(input.latestRun)) return "interrupted";
  const runKind = pausedOrErrorKind(input);
  if (runKind !== undefined) return runKind;
  if (input.sourceCount === 0) return "empty";
  if (lifecycleState === "ready" && input.documentCount !== 0) return readyKind(input);
  return "needs-processing";
}

export function podState(input: PodStateInput): PodRowState {
  return stateFor(podStateKind(input), input.connectorAuthRef);
}

function capsuleRowStateKind(capsule: CapsuleListEntry): PodRowStateKind {
  return podStateKind({
    lifecycleState: capsule.lifecycleState,
    sourceCount: capsule.sourceCount,
    documentCount: capsule.knowledgePod?.counts?.documentCount,
    searchModelChanged: searchModelChanged(capsule),
    failedDocuments: capsule.failedDocuments,
    latestRun: capsule.latestRun,
  });
}

/** State shown immediately by a window that has requested deletion. */
export const deletingPodRowState: PodRowState = STATES.deleting;

export function capsuleRowState(capsule: CapsuleListEntry): PodRowState {
  return stateFor(capsuleRowStateKind(capsule), capsule.connectorAuthRef);
}

/** Whether the row's meta line names the changed search model. */
export function capsuleNeedsNewSearchModel(capsule: CapsuleListEntry): boolean {
  if (capsule.lifecycleState === "error") return stoppedByChangedModel(capsule.latestRun);
  return capsule.lifecycleState === "ready" && searchModelChanged(capsule);
}

type SetReadiness = NonNullable<CapsuleSetListEntry["knowledgePod"]>["readiness"] | undefined;

export interface PodSetRowLevel {
  readonly tone: PodRowTone;
  readonly glyph: PodRowGlyph;
}

/**
 * A collection's level. Its word stays the readiness label the product already shows, and its one
 * action is always Use in chat: a collection has no processing of its own, and a chat says which
 * member cannot answer yet.
 */
export function capsuleSetRowLevel(readiness: SetReadiness): PodSetRowLevel {
  if (readiness === "ready") return { tone: "ok", glyph: "success" };
  if (readiness === "indexing") return { tone: "run", glyph: "clock" };
  if (readiness === "error") return { tone: "danger", glyph: "error" };
  if (readiness === "stale" || readiness === "degraded" || readiness === "unavailable")
    return { tone: "warn", glyph: "alert" };
  return { tone: "hint", glyph: "folder" };
}
