// Repairs an unreadable record of the central search model when the store is opened (FU-1218-35.4).
//
// An intact model reference or the saved activation can repair the active record. A target that
// cannot be read is discarded with its unused shadow index.

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { ACTIVITY_LOG_DIAGNOSTIC_FIELDS } from "@oscharko-dev/keiko-contracts/runtime/activity-log-diagnostic-fields";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";

import {
  ACTIVE_BACKUP_KEY,
  ACTIVE_KEY,
  TARGET_KEY,
  discardMigrationRecord,
  inTransaction,
  isEpoch,
  parseActiveRecord,
  parseModelRef,
  parseTargetRecord,
  readMetaRecord,
  writeMeta,
  type MetaRecord,
} from "./embedding-migration-record.js";
import { KnowledgeStoreError } from "./errors.js";
import {
  emitKnowledgeLogEvent,
  knowledgeErrorKind,
  knowledgeFailureEvidence,
  type KnowledgeLogSink,
} from "./knowledge-log.js";

const SEARCH_MODEL_RECORD_REPAIR_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "knowledge.store.search-model-record-repair",
  category: "diagnostic",
  owner: "keiko-local-knowledge",
  emitter: "embedding-migration-repair.repairSearchModelRecords",
  fields: {
    record: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["active", "target"],
    },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["model-kept", "pod-model-adopted", "record-removed", "change-discarded", "failed"],
    },
    droppedShadowRowCount: { type: "integer", dataClass: "count", required: true },
    failureKind: { type: "string", dataClass: "error-kind", required: false, maxLength: 64 },
    ...ACTIVITY_LOG_DIAGNOSTIC_FIELDS,
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["knowledge-store-corruption"],
  proofIds: ["knowledge.store.search-model-record-repair.outcome"],
  releaseImpact: "patch",
});

interface Repair {
  readonly outcome: "model-kept" | "record-removed" | "change-discarded";
  readonly droppedShadowRowCount: number;
}

// Work that was bound to the lost record must not pass for current. Use the store clock when the
// old count is lost or has no safe successor.
function repairActive(db: DatabaseSync, record: MetaRecord | undefined, now: number): Repair {
  const saved = readMetaRecord(db, ACTIVE_BACKUP_KEY);
  const backup = parseActiveRecord(saved?.record);
  const model = backup ?? parseModelRef(record);
  if (model === undefined) {
    const witnesses = [
      db.prepare("SELECT 1 FROM capsules LIMIT 1").get(),
      readMetaRecord(db, TARGET_KEY),
      saved,
    ];
    if (witnesses.some((witness) => witness !== undefined)) {
      throw new KnowledgeStoreError("The last activated search model could not be established.");
    }
    // With no pods, committed activation, or pending change, the configuration can be used again.
    db.prepare("DELETE FROM schema_meta WHERE key = :k").run({ k: ACTIVE_KEY });
    return { outcome: "record-removed", droppedShadowRowCount: 0 };
  }
  const knownEpochs = [record?.epoch, backup?.epoch].filter(isEpoch);
  const successor = Math.max(...knownEpochs) + 1;
  writeMeta(db, ACTIVE_KEY, {
    modelId: model.modelId,
    provider: model.provider,
    epoch: isEpoch(successor) ? successor : now,
  });
  return { outcome: "model-kept", droppedShadowRowCount: 0 };
}

// Without its target nobody can tell which model the shadow vectors belong to, so the change ends as
// if it had been stopped. The old index keeps answering, and the hub offers the change again.
function repairTarget(db: DatabaseSync): Repair {
  return { outcome: "change-discarded", droppedShadowRowCount: discardMigrationRecord(db) };
}

const RECORDS = [
  { record: "active", key: ACTIVE_KEY, parse: parseActiveRecord, repair: repairActive },
  { record: "target", key: TARGET_KEY, parse: parseTargetRecord, repair: repairTarget },
] as const;

type RecordRule = (typeof RECORDS)[number];

function repairCandidate(
  db: DatabaseSync,
  rule: RecordRule,
):
  | { readonly action: "repair"; readonly record: MetaRecord | undefined }
  | {
      readonly action: "save-active";
      readonly active: NonNullable<ReturnType<typeof parseActiveRecord>>;
    }
  | undefined {
  const stored = readMetaRecord(db, rule.key);
  const canBackUp = rule.record === "active";
  const backup = canBackUp ? readMetaRecord(db, ACTIVE_BACKUP_KEY) : undefined;
  if ([stored, backup].every((candidate) => candidate === undefined)) return undefined;
  const record = stored?.record;
  if (rule.parse(record) === undefined) return { action: "repair", record };
  if (!canBackUp) return undefined;
  if (parseActiveRecord(backup?.record) !== undefined) return undefined;
  const active = parseActiveRecord(record);
  return active === undefined ? undefined : { action: "save-active", active };
}

function repairRecord(db: DatabaseSync, rule: RecordRule, now: number): Repair | undefined {
  if (repairCandidate(db, rule) === undefined) return undefined;
  return inTransaction(db, () => {
    // Recheck under the write lock so a later activation cannot be replaced by an older copy.
    const candidate = repairCandidate(db, rule);
    if (candidate?.action === "repair") return rule.repair(db, candidate.record, now);
    if (candidate?.action === "save-active") writeMeta(db, ACTIVE_KEY, candidate.active);
    return undefined;
  });
}

// A repair that fails does not close the store: what needs no search model still works, and the
// readers keep refusing the record until a later open repairs it.
export function repairSearchModelRecords(
  db: DatabaseSync,
  now: () => number,
  logSink: KnowledgeLogSink | undefined,
): void {
  for (const rule of RECORDS) {
    try {
      const repair = repairRecord(db, rule, now());
      if (repair === undefined) continue;
      emitKnowledgeLogEvent(
        logSink,
        activityLogEvent(
          SEARCH_MODEL_RECORD_REPAIR_OPERATION,
          { correlationId: randomUUID(), level: "warn", errorKind: "read-failed" },
          { record: rule.record, ...repair },
        ),
      );
    } catch (error) {
      const failure = new KnowledgeStoreError("Search model record repair did not commit.", {
        cause: error,
      });
      emitKnowledgeLogEvent(
        logSink,
        activityLogEvent(
          SEARCH_MODEL_RECORD_REPAIR_OPERATION,
          { correlationId: randomUUID(), level: "error", errorKind: "write-failed" },
          {
            record: rule.record,
            outcome: "failed",
            droppedShadowRowCount: 0,
            failureKind: knowledgeErrorKind(error),
            ...knowledgeFailureEvidence(logSink, failure),
          },
        ),
      );
    }
  }
}
