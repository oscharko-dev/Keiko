// Which pods an indexing run is writing right now, in this process.
//
// An indexing run and the search-model cutover (#4821) both replace the rows of a pod. A run pins
// the pod's model and keeps snapshots of the rows it replaces, so a cutover in between would hand it
// a pod whose rows it no longer owns: comparing model names cannot tell two cutovers in a row from
// none. The two therefore never overlap: the cutover refuses a pod that is held here, and the
// migration run waits for it. A second indexing run of the same pod waits for the first.
//
// The job table cannot answer this: a run that can be continued after a restart keeps its row
// `running` while nothing writes the pod.

import type { DocumentId, KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";

import type { CentralEmbeddingModel } from "../retrieval/central-embedding-model.js";

interface PodHold {
  readonly replacingModel: () => boolean;
  /** Whether the pod's stored index is complete right now, although the run is writing it. */
  readonly indexIsComplete: () => boolean;
  /** The model questions are asked with now, when the starter of the run can tell. */
  readonly searchModel: SearchModelReader | undefined;
}

/** Read at every question: a cutover or a new configuration can change the model during a run. */
export type SearchModelReader = () => CentralEmbeddingModel | undefined;

const HOLDS = new Map<string, Set<PodHold>>();
// The files a run in this process has read and not yet finished, oldest first. Display names for
// the person; never logged or stored.
const DOCUMENTS = new Map<string, Map<string, string>>();
const RELEASE_WAITERS = new Map<string, Set<() => void>>();

/**
 * Marks the pod as being indexed until the returned function is called. Safe to call twice. A run
 * that says nothing about the index it leaves in place keeps questions waiting.
 */
export function holdPodForIndexing(
  capsuleId: KnowledgeCapsuleId,
  indexIsComplete: () => boolean = () => false,
  searchModel?: SearchModelReader,
  replacingModel: () => boolean = () => false,
): () => void {
  const key = String(capsuleId);
  const holds = HOLDS.get(key) ?? new Set<PodHold>();
  HOLDS.set(key, holds);
  const hold: PodHold = { indexIsComplete, searchModel, replacingModel };
  holds.add(hold);
  return (): void => {
    if (!holds.delete(hold) || holds.size > 0) return;
    HOLDS.delete(key);
    DOCUMENTS.delete(key);
    const waiters = RELEASE_WAITERS.get(key) ?? [];
    RELEASE_WAITERS.delete(key);
    for (const resume of waiters) resume();
  };
}

/**
 * Whether a run is writing the pod in this process and every one says that the index in place is
 * complete. False without a run here: what an interrupted run left is on record in the store.
 */
export function runningIndexIsComplete(capsuleId: KnowledgeCapsuleId): boolean {
  const holds = HOLDS.get(String(capsuleId));
  return holds !== undefined && [...holds].every((hold) => hold.indexIsComplete());
}

/** The model questions are asked with while a run writes the pod, when its starter named one. */
export function runningSearchModel(
  capsuleId: KnowledgeCapsuleId,
): CentralEmbeddingModel | undefined {
  const holds = [...(HOLDS.get(String(capsuleId)) ?? [])];
  return holds.find((hold) => hold.searchModel !== undefined)?.searchModel?.();
}

export function noteRunningDocument(
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
  relativePath: string,
): void {
  const key = String(capsuleId);
  const open = DOCUMENTS.get(key) ?? new Map<string, string>();
  DOCUMENTS.set(key, open);
  open.set(String(documentId), relativePath.split(/[\\/]/u).at(-1) ?? relativePath);
}

export function noteFinishedDocument(capsuleId: KnowledgeCapsuleId, documentId: DocumentId): void {
  DOCUMENTS.get(String(capsuleId))?.delete(String(documentId));
}

/**
 * The oldest file a run in this process has not finished: the one the run's "x of y" counts. Files
 * that share one embedding call finish together, so the first of them is named until then.
 */
export function runningDocumentName(capsuleId: KnowledgeCapsuleId): string | undefined {
  return DOCUMENTS.get(String(capsuleId))?.values().next().value;
}

export function isPodBeingIndexed(capsuleId: KnowledgeCapsuleId, phase?: "replacement"): boolean {
  const holds = HOLDS.get(String(capsuleId));
  if (holds === undefined) return false;
  return phase === undefined || [...holds].some((hold) => hold.replacingModel());
}

/** Resolves once no indexing run writes the pod, or when the signal aborts. */
export async function waitUntilPodIsIdle(
  capsuleId: KnowledgeCapsuleId,
  signal: AbortSignal | undefined,
): Promise<void> {
  const key = String(capsuleId);
  if (signal?.aborted === true || !HOLDS.has(key)) return;
  await new Promise<void>((resolve) => {
    const waiters = RELEASE_WAITERS.get(key) ?? new Set<() => void>();
    RELEASE_WAITERS.set(key, waiters);
    const settle = (): void => {
      waiters.delete(settle);
      signal?.removeEventListener("abort", settle);
      resolve();
    };
    waiters.add(settle);
    signal?.addEventListener("abort", settle, { once: true });
  });
}
