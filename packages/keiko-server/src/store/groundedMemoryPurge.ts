import type { DatabaseSync } from "node:sqlite";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { ServerLogSink } from "../observability/index.js";

// #4215: a stored grounded answer never carries the memory result of its turn. That result holds
// memory text and candidate bodies; a memory the person later deletes must not survive as text in
// an old chat row. The live response may still carry it; the store keeps only the `memoryContext`
// ids on the message.

const STORE_GROUNDED_MEMORY_PURGE_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "store.grounded-memory.purged",
  category: "setup",
  owner: "keiko-server",
  emitter: "store.groundedMemoryPurge.purgeStoredGroundedMemory",
  fields: {
    purgedCount: { type: "integer", dataClass: "count", required: true },
    storeSchemaVersion: { type: "integer", dataClass: "safe-version", required: true },
  },
  causal: "none",
  lifecycle: "end",
  analyzerProjection: "capability",
  failureClasses: ["ui-store-migration"],
  proofIds: ["store.grounded-memory.purged.count"],
  releaseImpact: "patch",
});

const PURGE_SQL = `
UPDATE chat_messages
SET grounded_answer_json = json_remove(grounded_answer_json, '$.memory')
WHERE grounded_answer_json IS NOT NULL
  AND json_valid(grounded_answer_json)
  AND json_type(grounded_answer_json, '$.memory') IS NOT NULL`;

/** Removes the stored memory result from every grounded answer row. Idempotent; one statement. */
export function purgeStoredGroundedMemory(db: DatabaseSync, activityLog?: ServerLogSink): number {
  const purgedCount = Number(db.prepare(PURGE_SQL).run().changes);
  activityLog?.write(
    activityLogEvent(
      STORE_GROUNDED_MEMORY_PURGE_OPERATION,
      {},
      { storeSchemaVersion: 81, purgedCount },
    ),
  );
  return purgedCount;
}
