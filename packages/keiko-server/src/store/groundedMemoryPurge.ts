import type { DatabaseSync } from "node:sqlite";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { ServerLogSink } from "../observability/index.js";

// #4215: a stored grounded answer never carries the memory result of its turn. That result holds
// memory text (the context text, the excerpts, earlier values, profile entries and candidate
// bodies), and a memory the person deletes must not survive as text in a chat row. The live
// response still carries the result for the disclosure of the latest answer.

/** The store schema version whose migration removes the memory result from existing rows. */
export const GROUNDED_MEMORY_PURGE_SCHEMA_VERSION = 91;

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

// One statement. A row whose JSON is not valid is left as it is: the reader already refuses it, and
// `json_remove` would raise on it and roll the whole migration back.
const PURGE_SQL = `
UPDATE chat_messages
SET grounded_answer_json = json_remove(grounded_answer_json, '$.memory')
WHERE grounded_answer_json IS NOT NULL
  AND json_valid(grounded_answer_json)
  AND json_type(grounded_answer_json, '$.memory') IS NOT NULL`;

/** Removes the stored memory result from every grounded answer row and reports the count. */
export function purgeStoredGroundedMemory(db: DatabaseSync, activityLog?: ServerLogSink): number {
  const purgedCount = Number(db.prepare(PURGE_SQL).run().changes);
  activityLog?.write(
    activityLogEvent(
      STORE_GROUNDED_MEMORY_PURGE_OPERATION,
      {},
      { storeSchemaVersion: GROUNDED_MEMORY_PURGE_SCHEMA_VERSION, purgedCount },
    ),
  );
  return purgedCount;
}
