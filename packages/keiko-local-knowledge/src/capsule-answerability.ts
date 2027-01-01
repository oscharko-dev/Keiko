// Whether a Knowledge Pod can answer a question right now, decided in one place for every caller
// (chat, hybrid grounding, the editor surface, the semantic search and the pod summary).
//
// Processing a pod again replaces its documents one by one, each in one transaction, so the index in
// place stays complete while the run goes on. The run itself says when it is not: on a pod's first
// processing and after the index had to be dropped. For a pod that an interrupted run left behind the
// store says it (`running-index-record.ts`): the last complete compatible index can answer after
// every staged replacement either publishes in full or ends with the process.

import type { KnowledgeCapsule } from "@oscharko-dev/keiko-contracts";

import { readActiveCentralEmbedding } from "./embedding-migration.js";
import {
  isPodBeingIndexed,
  runningIndexIsComplete,
  runningSearchModel,
} from "./indexing/active-runs.js";
import { hasPendingWithdrawal, recordedIndexIsComplete } from "./indexing/running-index-record.js";
import { isSameCentralModel } from "./retrieval/central-embedding-model.js";
import type { KnowledgeStore } from "./store.js";

// A bounded attempt may keep only some vectors for resume. The checkpoint can also describe a
// staged update while the old rows still hold a vector for every passage. Check the live rows
// before withholding a document, so that a staged update cannot hide its published predecessor.
const UNPUBLISHED_INDEX_CHECK = [
  "checkpoint.phase <> 'complete'",
  "AND EXISTS (SELECT 1 FROM chunks AS passage",
  "WHERE passage.capsule_id = checkpoint.capsule_id AND passage.document_id = checkpoint.document_id",
  "AND NOT EXISTS (SELECT 1 FROM vectors AS vector",
  "WHERE vector.capsule_id = passage.capsule_id AND vector.chunk_id = passage.id))",
].join(" ");

export const UNPUBLISHED_INDEX_DOCUMENTS_SQL =
  "SELECT checkpoint.document_id FROM extraction_checkpoints AS checkpoint " +
  `WHERE checkpoint.capsule_id = :capsule_id AND ${UNPUBLISHED_INDEX_CHECK}`;

// Scope SQL binds either pod ids or [pod id, source id] pairs. Project just the pod ids here.
// The caller still applies its own source and chunk filters to every candidate.
export const UNPUBLISHED_LEXICAL_DOCUMENTS_SQL =
  "SELECT checkpoint.capsule_id, checkpoint.document_id FROM extraction_checkpoints AS checkpoint " +
  "WHERE checkpoint.capsule_id IN (SELECT CASE WHEN type = 'array' " +
  "THEN json_extract(value, '$[0]') ELSE CAST(value AS TEXT) END FROM json_each(:pods_json)) " +
  `AND ${UNPUBLISHED_INDEX_CHECK}`;

export const PUBLISHED_INDEX_EXISTS_SQL =
  "SELECT 1 FROM vectors WHERE capsule_id = :capsule_id " +
  `AND document_id NOT IN (${UNPUBLISHED_INDEX_DOCUMENTS_SQL}) LIMIT 1`;

type AnsweringCapsule = Pick<KnowledgeCapsule, "id" | "lifecycleState" | "embeddingModelIdentity">;

// Every question is asked with the active model of all pods. A pod another model indexed is refused
// by the search until its replacement index is in service, so it must not be called answering.
function isOnActiveModel(store: KnowledgeStore, capsule: AnsweringCapsule): boolean {
  const active = runningSearchModel(capsule.id) ?? readActiveCentralEmbedding(store);
  return active === undefined || isSameCentralModel(capsule.embeddingModelIdentity, active);
}

function indexInPlaceIsComplete(store: KnowledgeStore, capsule: AnsweringCapsule): boolean {
  return isPodBeingIndexed(capsule.id)
    ? runningIndexIsComplete(capsule.id)
    : recordedIndexIsComplete(store._internal.db, capsule.id);
}

/**
 * The pod is being processed again, or waits for its interrupted run to be continued, and still
 * answers from the index it had before.
 */
export function capsuleAnswersWhileIndexing(
  store: KnowledgeStore,
  capsule: AnsweringCapsule,
): boolean {
  return (
    capsule.lifecycleState === "indexing" &&
    indexInPlaceIsComplete(store, capsule) &&
    isOnActiveModel(store, capsule) &&
    store._internal.db.prepare(PUBLISHED_INDEX_EXISTS_SQL).get({ capsule_id: capsule.id }) !==
      undefined
  );
}

/** The pod is ready, or is being processed again while its last index still answers. */
export function capsuleCanAnswer(store: KnowledgeStore, capsule: AnsweringCapsule): boolean {
  if (capsule.lifecycleState !== "ready") return capsuleAnswersWhileIndexing(store, capsule);
  const { db } = store._internal;
  const scope = { capsule_id: capsule.id };
  return (
    !hasPendingWithdrawal(db, capsule.id, true) &&
    (db.prepare(`${UNPUBLISHED_INDEX_DOCUMENTS_SQL} LIMIT 1`).get(scope) === undefined ||
      db.prepare(PUBLISHED_INDEX_EXISTS_SQL).get(scope) !== undefined)
  );
}
