// Whether a Knowledge Pod can answer a question right now, decided in one place for every caller
// (chat, hybrid grounding, the editor surface, the semantic search and the pod summary).
//
// Processing a pod again replaces its documents one by one, each in one transaction, so the index in
// place stays complete while the run goes on. The run itself says when it is not: on a pod's first
// processing, while a large page-windowed document is rebuilt in place, and after the index had to be
// dropped. A pod that an interrupted run left behind has nobody to vouch for it: it waits until the
// run that continues it has ended.

import type { KnowledgeCapsule } from "@oscharko-dev/keiko-contracts";

import { readActiveCentralEmbedding } from "./embedding-migration.js";
import { runningIndexIsComplete, runningSearchModel } from "./indexing/active-runs.js";
import { countVectorsForCapsule } from "./indexing/vector-persist.js";
import { isSameCentralModel } from "./retrieval/central-embedding-model.js";
import type { KnowledgeStore } from "./store.js";

type AnsweringCapsule = Pick<KnowledgeCapsule, "id" | "lifecycleState" | "embeddingModelIdentity">;

// Every question is asked with the active model of all pods. A pod another model indexed is refused
// by the search until its replacement index is in service, so it must not be called answering.
function isOnActiveModel(store: KnowledgeStore, capsule: AnsweringCapsule): boolean {
  const active = runningSearchModel(capsule.id) ?? readActiveCentralEmbedding(store);
  return active === undefined || isSameCentralModel(capsule.embeddingModelIdentity, active);
}

/** The pod is being processed again and still answers from the index it had before. */
export function capsuleAnswersWhileIndexing(
  store: KnowledgeStore,
  capsule: AnsweringCapsule,
): boolean {
  return (
    capsule.lifecycleState === "indexing" &&
    runningIndexIsComplete(capsule.id) &&
    isOnActiveModel(store, capsule) &&
    countVectorsForCapsule(store._internal.db, capsule.id) > 0
  );
}

/** The pod is ready, or is being processed again while its last index still answers. */
export function capsuleCanAnswer(store: KnowledgeStore, capsule: AnsweringCapsule): boolean {
  return capsule.lifecycleState === "ready" || capsuleAnswersWhileIndexing(store, capsule);
}
