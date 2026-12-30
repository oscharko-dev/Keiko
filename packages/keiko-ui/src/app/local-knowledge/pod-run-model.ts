// What the pod page's progress card shows while a pod is processed
// (design-system/knowledge-pods.html#mock-long). Pure: it maps the indexer's real phases and counts
// into the three steps a person reads, and it shows only what the data proves.

import type {
  CapsuleHealth,
  ExtractionPhase,
  LargeDocumentJobProgress,
  LocalKnowledgeRunLargeDocument,
} from "@oscharko-dev/keiko-contracts";

/**
 * Whether the pod's questions are answered while a run is under way: the server says so once the run
 * replaces the index, and until the run has begun (it checks the model first, or waits for another
 * run on the pod) the pod is still ready.
 */
export function podKeepsAnswering(
  lifecycleState: CapsuleHealth["lifecycleState"],
  health: {
    readonly documentCount?: number | undefined;
    readonly answersWhileIndexing?: boolean | undefined;
    readonly vectorCompatible?: boolean | undefined;
  },
): boolean {
  if (health.documentCount === 0 && health.answersWhileIndexing !== true) return false;
  const answers = lifecycleState === "ready" || health.answersWhileIndexing === true;
  return answers && (health.vectorCompatible ?? true);
}

type RunStepKey = "read" | "split" | "search";
type RunStepStatus = "done" | "now" | "later";

export interface RunStep {
  readonly key: RunStepKey;
  readonly status: RunStepStatus;
}

/** The step the indexer is in: Read text, Split into passages or Make searchable. */
const CURRENT_STEP: Readonly<Record<ExtractionPhase, RunStepKey | "all-done" | undefined>> = {
  preflight: "read",
  extracting: "read",
  extracted: "split",
  chunking: "split",
  chunked: "search",
  embedding: "search",
  embedded: "all-done",
  complete: "all-done",
  cancelled: undefined,
  failed: undefined,
};

const ORDER: readonly RunStepKey[] = ["read", "split", "search"];

function stepStatus(position: number, current: number): RunStep["status"] {
  if (position < current) return "done";
  return position === current ? "now" : "later";
}

export function runSteps(phase: ExtractionPhase): readonly RunStep[] {
  const current = CURRENT_STEP[phase];
  const index =
    current === undefined || current === "all-done" ? ORDER.length : ORDER.indexOf(current);
  return ORDER.map((key, position) => ({
    key,
    status: stepStatus(position, index),
  }));
}

/** A document whose run is under way in this job: not finished, not stopped. */
export function isActiveLargeDocument(progress: Pick<LargeDocumentJobProgress, "phase">): boolean {
  const step = CURRENT_STEP[progress.phase];
  return step !== undefined && step !== "all-done";
}

/** The large document being read now: the most recently advanced active one. */
export function currentLargeDocument(
  progress: readonly LargeDocumentJobProgress[],
): LargeDocumentJobProgress | undefined {
  return progress.find(isActiveLargeDocument);
}

/**
 * The step an estimate may be made for, with its done and total counts: Make searchable, or Read
 * text once the page total is known. Splitting has no total, so it has no estimate.
 */
export function estimableStep(
  progress: LocalKnowledgeRunLargeDocument,
): { readonly key: string; readonly done: number; readonly total: number } | undefined {
  const step = CURRENT_STEP[progress.phase];
  const id = String(progress.documentId);
  if (step === "search" && progress.chunkCount > 0) {
    return { key: `${id}:search`, done: progress.embeddedChunkCount, total: progress.chunkCount };
  }
  if (step === "read" && progress.totalPages !== undefined && progress.totalPages > 0) {
    return { key: `${id}:read`, done: progress.processedPages, total: progress.totalPages };
  }
  return undefined;
}

/** A share in [0, 1] for a bar, or undefined without a total. */
export function share(done: number, total: number | undefined): number | undefined {
  if (total === undefined || total <= 0) return undefined;
  return Math.max(0, Math.min(1, done / total));
}

export function wholePercent(value: number): number {
  return Math.floor(value * 100);
}

/** Documents finished in a run: read, skipped as unchanged, or not readable. */
export function finishedDocuments(job: {
  readonly processedDocuments: number;
  readonly failedDocuments: number;
  readonly skippedDocuments: number;
}): number {
  return job.processedDocuments + job.failedDocuments + job.skippedDocuments;
}

/** "Document x of y": the one being read now, never past the total. */
export function currentDocumentNumber(finished: number, total: number): number {
  return Math.max(1, Math.min(total, finished + 1));
}
