// A pod's pin names the embedding space (fingerprint) of its oldest vectors. A refresh that found a
// drifted fingerprint moves the pin only once no vector of an earlier space remains, so a failed,
// cancelled or partial refresh never passes for a renewed pod; where it wrote no newer vector, the
// pod's vector index stays usable. The pin is settled where an indexing run ends and where a
// connector sync prunes removed items. The other removals leave no vector under an older pin: a
// repository prune follows its run's own prune, a disconnect removes every source, and retention has
// no product caller. A run cut off by the process ending is settled by the pod's next run. A pod or
// a vector without a fingerprint says nothing about a space.

import type { KnowledgeCapsule, KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";

import { getCapsule, updateCapsuleEmbeddingModelIdentity } from "../capsule-lifecycle.js";
import { logDigest, type KnowledgeLogSink } from "../knowledge-log.js";
import type { KnowledgeStore } from "../store.js";
import { emitPreflightActivity } from "./preflight-activity-log.js";

const SELECT_OLDEST_SPACE_SQL = [
  "SELECT embedding_space_fingerprint AS fingerprint FROM vectors",
  "WHERE capsule_id = :c AND embedding_space_fingerprint IS NOT NULL",
  "ORDER BY created_at, id LIMIT 1",
].join(" ");

export interface EmbeddingSpacePinRun {
  /** The correlation id of the run that settles the pin. */
  readonly jobId: string;
  readonly logSink?: KnowledgeLogSink | undefined;
}

/** Returns the pod when the pin had to be moved. */
export function settleEmbeddingSpacePin(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  run: EmbeddingSpacePinRun,
): KnowledgeCapsule | undefined {
  const identity = getCapsule(store, capsuleId)?.embeddingModelIdentity;
  if (identity?.embeddingSpaceFingerprint === undefined) return undefined;
  const oldest = store._internal.db
    .prepare(SELECT_OLDEST_SPACE_SQL)
    .get({ c: String(capsuleId) }) as { readonly fingerprint: string } | undefined;
  if (oldest === undefined || oldest.fingerprint === identity.embeddingSpaceFingerprint) {
    return undefined;
  }
  const settled = updateCapsuleEmbeddingModelIdentity(store, capsuleId, {
    ...identity,
    embeddingSpaceFingerprint: oldest.fingerprint,
  });
  emitPreflightActivity(
    run.logSink,
    { jobId: run.jobId, capsuleIdDigest: logDigest(String(capsuleId)) },
    {
      op: "embedding.preflight.identity-settled",
      observedDimensions: identity.vectorDimensions,
      providerDigest: logDigest(identity.provider),
    },
  );
  return settled;
}
