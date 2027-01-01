// Why a pod's documents failed, from the run's closed error code (never its message). One rule for
// the row's meta line and the pod page's hint, so neither calls a model failure an unreadable file.

import type { LocalKnowledgeCapsuleRunSummary } from "@oscharko-dev/keiko-contracts";
import { INDEXING_SEARCH_MODEL_CHANGED_ERROR_CODES } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-records";

/**
 * The codes the indexer reports when the search (embedding) model did not take a document: it was
 * not reachable, or its adapter refused or failed. Either way the file itself is not at fault.
 */
const SEARCH_MODEL_FAILURE: ReadonlySet<string> = new Set([
  "EMBEDDING_GATEWAY_UNAVAILABLE",
  "EMBEDDING_ADAPTER_FAILED",
]);

/** The central search model changed, or was being changed: nothing is broken, the pod is processed again. */
const SEARCH_MODEL_CHANGED: ReadonlySet<string> = new Set(
  INDEXING_SEARCH_MODEL_CHANGED_ERROR_CODES,
);

export type FailureCause = "search-model" | "search-model-changed" | "document";

export function failureCause(code: string | undefined): FailureCause {
  if (code === undefined) return "document";
  if (SEARCH_MODEL_CHANGED.has(code)) return "search-model-changed";
  return SEARCH_MODEL_FAILURE.has(code) ? "search-model" : "document";
}

/** The change to another search model was still under way: a new run waits for its end. */
export function searchModelBeingChanged(code: string | undefined): boolean {
  return code === "SEARCH_MODEL_CHANGE_RUNNING";
}

/** The search model changed under the newest run: the pod is processed again, nothing is broken. */
export function stoppedByChangedModel(
  run: Pick<LocalKnowledgeCapsuleRunSummary, "status" | "lastErrorCode"> | undefined,
): boolean {
  return run?.status === "failed" && failureCause(run.lastErrorCode) === "search-model-changed";
}

/** The pod was processed with a search model that is no longer the active one: it answers nothing. */
export function onEarlierSearchModel(capsule: {
  readonly knowledgePod?:
    { readonly embeddingCompatibilityStatus?: string | undefined } | undefined;
}): boolean {
  return capsule.knowledgePod?.embeddingCompatibilityStatus === "incompatible";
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

/** How a pod is named when its newest run says more than its lifecycle. */
export type RunNamedState = "interrupted" | "paused";

/**
 * A badge has no own tone for these: an interrupted pod is amber, like one that needs processing,
 * and a paused one is neutral, like a draft.
 */
export function badgeState<State extends string>(state: State): State | "stale" | "draft" {
  if (state === "interrupted") return "stale";
  return state === "paused" ? "draft" : state;
}

/** A ready pod that answers nothing: left behind by a model change, or with nothing in it. */
function cannotAnswer(capsule: Parameters<typeof shownLifecycleState>[0]): boolean {
  return (
    onEarlierSearchModel(capsule) ||
    capsule.sourceCount === 0 ||
    capsule.knowledgePod?.counts?.documentCount === 0
  );
}

/** What the newest run says beyond the lifecycle; neither case is a failure, so never red. */
function runNamedState({
  lifecycleState,
  latestRun,
  sourceCount,
}: Parameters<typeof shownLifecycleState>[0]): RunNamedState | undefined {
  if (lifecycleState !== "indexing" && lifecycleState !== "error") return undefined;
  // A cut-off run that cannot be continued settles the pod as an error.
  if (runWasInterrupted(latestRun)) return "interrupted";
  // A first run a person paused has nothing to search yet, which the server records as an error.
  if (lifecycleState === "error" && latestRun?.status === "cancelled" && sourceCount !== 0)
    return "paused";
  return undefined;
}

/**
 * The lifecycle state a pod is named with. The server marks a pod whose run ended on a changed
 * search model as an error; for a person it needs processing, and no surface may call it failed. A
 * ready pod that was left behind by a change of the search model needs processing as well. A pod
 * whose run a restart cut off is not being processed and has not failed: it is interrupted. One a
 * person paused is paused.
 */
export function shownLifecycleState<State extends string>(capsule: {
  readonly lifecycleState: State;
  readonly sourceCount?: number | undefined;
  readonly latestRun?: LocalKnowledgeCapsuleRunSummary | undefined;
  readonly knowledgePod?:
    | {
        readonly counts?: { readonly documentCount: number } | undefined;
        readonly embeddingCompatibilityStatus?: string | undefined;
      }
    | undefined;
}): State | "stale" | RunNamedState {
  const { lifecycleState, latestRun } = capsule;
  const named = runNamedState(capsule);
  if (named !== undefined) return named;
  if (lifecycleState === "ready" && cannotAnswer(capsule)) return "stale";
  return lifecycleState === "error" && stoppedByChangedModel(latestRun) ? "stale" : lifecycleState;
}
