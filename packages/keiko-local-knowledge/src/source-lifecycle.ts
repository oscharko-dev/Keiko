// source-lifecycle.ts — typed CRUD over `capsule_sources`. Every read is capsule-scoped:
// there is intentionally no `listAllSources(store)`. Deletion verifies the (capsuleId,
// sourceId) tuple matches a row BEFORE issuing DELETE so a wrong-tuple call cannot succeed
// by chance (a plain DELETE with COUNT-on-changes still races with concurrent CASCADE
// deletes of the parent capsule, but the verify+delete sequence is correct under WAL's
// single-writer semantics).

import type {
  KnowledgeCapsuleId,
  KnowledgeSource,
  KnowledgeSourceId,
  KnowledgeSourceScope,
} from "@oscharko-dev/keiko-contracts";
import { validateKnowledgeSourceScope } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-validation";

import { getCapsule, writeCapsuleState } from "./capsule-lifecycle.js";
import { PUBLISHED_INDEX_EXISTS_SQL } from "./capsule-answerability.js";
import {
  logInterruptedPodSettlement,
  settleInterruptedPodRows,
  type SettledPodState,
} from "./indexing/settled-pod-state.js";
import { inTransaction } from "./embedding-migration-record.js";
import { deleteConnectorItemFingerprints } from "./connector-item-fingerprints.js";
import {
  deleteConnectorSourceMetadata,
  readConnectorSourceMetadata,
} from "./connector-source-metadata.js";
import {
  deleteRunningIndexRecord,
  readRunningIndexRecord,
  recordedIndexIsComplete,
  writeRunningIndexRecord,
  type RunningIndexRecord,
} from "./indexing/running-index-record.js";
import { assertSafeDisplayField, assertSafeOptionalDisplayField } from "./display-validation.js";
import { KnowledgeNotFoundError, KnowledgeStoreError, refusedInsertError } from "./errors.js";
import { deleteDocumentRow, listPersistedDocumentsForSource } from "./discovery/persist.js";
import type { AuditEventSink } from "./privacy/types.js";
import type { KnowledgeStore } from "./store.js";
import { rollBackFailedTransaction } from "./transaction.js";

export interface AddCapsuleSourceInput {
  readonly id: KnowledgeSourceId;
  readonly displayName: string;
  readonly description?: string;
  readonly tags: readonly string[];
  readonly scope: KnowledgeSourceScope;
}

interface CapsuleSourceRow {
  readonly id: string;
  readonly capsule_id: string;
  readonly display_name: string;
  readonly description: string | null;
  readonly tags_json: string;
  readonly scope_kind: string;
  readonly scope_json: string;
  readonly created_at: number;
  readonly updated_at: number;
}

interface SourceParams extends Readonly<Record<string, string | number | null>> {
  readonly id: KnowledgeSourceId;
  readonly display_name: string;
  readonly description: string | null;
  readonly tags_json: string;
  readonly scope_kind: string;
  readonly scope_json: string;
  readonly created_at: number;
  readonly updated_at: number;
}

// KEIKO-0246: exported (not re-exported through the package barrel — index.ts continues to
// whitelist the addSourceToCapsule/listCapsuleSources/removeSourceFromCapsule/
// updateSourceScopeInCapsule/AddCapsuleSourceInput surface only) so composition.ts's batch
// runAddSourcesTransaction can reuse the same INSERT text and scope serialisation instead of
// carrying byte-identical duplicates that a future schema change would silently desync.
export const INSERT_SQL =
  "INSERT INTO capsule_sources (id, capsule_id, display_name, description, tags_json, scope_kind, scope_json, created_at, updated_at) VALUES (:id, :capsule_id, :display_name, :description, :tags_json, :scope_kind, :scope_json, :created_at, :updated_at)";

export const INSERT_KNOWLEDGE_SOURCE_SQL =
  "INSERT INTO knowledge_sources (id, display_name, description, tags_json, scope_kind, scope_json, created_at, updated_at) VALUES (:id, :display_name, :description, :tags_json, :scope_kind, :scope_json, :created_at, :updated_at) ON CONFLICT(id) DO UPDATE SET display_name = excluded.display_name, description = excluded.description, tags_json = excluded.tags_json, scope_kind = excluded.scope_kind, scope_json = excluded.scope_json, updated_at = excluded.updated_at";

const SELECT_BY_CAPSULE_SQL =
  "SELECT ks.* FROM capsule_sources AS cs JOIN knowledge_sources AS ks ON ks.id = cs.id WHERE cs.capsule_id = :c ORDER BY cs.created_at ASC, cs.id ASC";

const SELECT_BY_TUPLE_SQL = "SELECT id FROM capsule_sources WHERE capsule_id = :c AND id = :s";

const DELETE_BY_TUPLE_SQL = "DELETE FROM capsule_sources WHERE capsule_id = :c AND id = :s";

const UPDATE_SOURCE_SCOPE_SQL =
  "UPDATE knowledge_sources SET scope_kind = :scope_kind, scope_json = :scope_json, updated_at = :updated_at WHERE id = :id";

const UPDATE_CAPSULE_SOURCE_SCOPE_SQL =
  "UPDATE capsule_sources SET scope_kind = :scope_kind, scope_json = :scope_json, updated_at = :updated_at WHERE capsule_id = :c AND id = :id";

function parseTags(json: string): readonly string[] {
  const parsed = JSON.parse(json) as unknown;
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((entry): entry is string => typeof entry === "string");
}

function assertSafeScope(scope: KnowledgeSourceScope): void {
  const result = validateKnowledgeSourceScope(scope);
  if (result.ok) return;
  throw new KnowledgeStoreError(result.errors.join(" "));
}

function parseScope(kind: string, json: string): KnowledgeSourceScope {
  const parsed = JSON.parse(json) as unknown;
  if (typeof parsed !== "object" || parsed === null) {
    throw new KnowledgeStoreError(`Corrupt capsule_sources.scope_json (kind=${kind}).`);
  }
  // The contract validators in keiko-contracts shape these on write; we trust the row.
  return { kind, ...parsed } as KnowledgeSourceScope;
}

function rowToSource(row: CapsuleSourceRow): KnowledgeSource {
  const base: KnowledgeSource = {
    id: row.id as KnowledgeSourceId,
    displayName: row.display_name,
    tags: parseTags(row.tags_json),
    scope: parseScope(row.scope_kind, row.scope_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  return row.description === null ? base : { ...base, description: row.description };
}

// KEIKO-0246: exported (see companion note on INSERT_SQL above) so composition.ts uses one
// scope serialisation for capsule_sources.scope_json instead of maintaining a byte-identical
// local copy.
export function scopeToJson(scope: KnowledgeSourceScope): string {
  // We persist only the fields beyond `kind` (kind lives in its own column). Build a
  // plain object copy without `kind` rather than destructuring + discarding, which the
  // lint config flags as an unused binding.
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(scope)) {
    if (key === "kind") continue;
    copy[key] = value;
  }
  return JSON.stringify(copy);
}

function sourceParams(input: AddCapsuleSourceInput, now: number): SourceParams {
  return {
    id: input.id,
    display_name: input.displayName,
    description: input.description ?? null,
    tags_json: JSON.stringify(input.tags),
    scope_kind: input.scope.kind,
    scope_json: scopeToJson(input.scope),
    created_at: now,
    updated_at: now,
  };
}

function insertSourceLink(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  params: SourceParams,
): void {
  const db = store._internal.db;
  db.exec("BEGIN");
  try {
    db.prepare(INSERT_KNOWLEDGE_SOURCE_SQL).run(params);
    db.prepare(INSERT_SQL).run({ ...params, capsule_id: capsuleId });
    db.exec("COMMIT");
  } catch (error) {
    rollBackFailedTransaction(db);
    throw refusedInsertError(error, {
      exists: "source already exists",
      failed: "failed to add source",
    });
  }
}

export function addSourceToCapsule(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  input: AddCapsuleSourceInput,
  auditSink?: AuditEventSink,
): KnowledgeSource {
  assertSafeDisplayField("displayName", input.displayName);
  assertSafeOptionalDisplayField("description", input.description);
  for (const tag of input.tags) {
    assertSafeDisplayField("tag", tag);
  }
  assertSafeScope(input.scope);
  const now = store._internal.now();
  insertSourceLink(store, capsuleId, sourceParams(input, now));
  const fetched = store._internal.db
    .prepare(SELECT_BY_TUPLE_SQL)
    .get({ c: capsuleId, s: input.id });
  if (fetched === undefined) {
    throw new KnowledgeStoreError(
      `addSourceToCapsule: insert succeeded but row not found for ${String(input.id)}`,
    );
  }
  const source = readSource(store, capsuleId, input.id);
  auditSink?.emit({
    kind: "source-added",
    capsuleId,
    sourceId: input.id,
    occurredAt: now,
  });
  return source;
}

function readSource(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  sourceId: KnowledgeSourceId,
): KnowledgeSource {
  const row = store._internal.db
    .prepare(
      "SELECT ks.* FROM capsule_sources AS cs JOIN knowledge_sources AS ks ON ks.id = cs.id WHERE cs.capsule_id = :c AND cs.id = :s",
    )
    .get({ c: capsuleId, s: sourceId });
  if (row === undefined) {
    throw new KnowledgeNotFoundError(
      `Source not found: capsule=${String(capsuleId)} source=${String(sourceId)}`,
    );
  }
  return rowToSource(row as unknown as CapsuleSourceRow);
}

export function listCapsuleSources(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
): readonly KnowledgeSource[] {
  const rows = store._internal.db.prepare(SELECT_BY_CAPSULE_SQL).all({ c: capsuleId });
  return rows.map((row) => rowToSource(row as unknown as CapsuleSourceRow));
}

export function updateSourceScopeInCapsule(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  sourceId: KnowledgeSourceId,
  scope: KnowledgeSourceScope,
  auditSink?: AuditEventSink,
): KnowledgeSource {
  assertSafeScope(scope);
  const current = readSource(store, capsuleId, sourceId);
  const now = store._internal.now();
  const params = {
    id: sourceId,
    scope_kind: scope.kind,
    scope_json: scopeToJson(scope),
    updated_at: now,
  };
  const db = store._internal.db;
  db.exec("BEGIN");
  try {
    const probe = db.prepare(SELECT_BY_TUPLE_SQL).get({ c: capsuleId, s: sourceId });
    if (probe === undefined) {
      throw new KnowledgeNotFoundError(
        `Source not found for tuple capsule=${String(capsuleId)} source=${String(sourceId)}`,
      );
    }
    db.prepare(UPDATE_SOURCE_SCOPE_SQL).run(params);
    db.prepare(UPDATE_CAPSULE_SOURCE_SCOPE_SQL).run({ ...params, c: capsuleId });
    db.exec("COMMIT");
  } catch (error) {
    rollBackFailedTransaction(db);
    throw error;
  }
  auditSink?.emit({
    kind: "source-rebound",
    capsuleId,
    sourceId,
    previousScopeKind: current.scope.kind,
    currentScopeKind: scope.kind,
    occurredAt: now,
  });
  return readSource(store, capsuleId, sourceId);
}

function settleAfterSourceRemoval(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  now: number,
): SettledPodState | "draft" | undefined {
  const capsule = getCapsule(store, capsuleId);
  if (capsule === undefined) return;
  const { db } = store._internal;
  if (capsule.sourceIds.length === 0) {
    deleteRunningIndexRecord(db, capsuleId);
    writeCapsuleState(db, capsuleId, "draft", now);
    return "draft";
  }
  const published = db.prepare(PUBLISHED_INDEX_EXISTS_SQL).get({ capsule_id: capsuleId });
  if (capsule.lifecycleState === "ready" && published === undefined) {
    writeCapsuleState(db, capsuleId, "stale", now);
    return "stale";
  }
  if (
    capsule.lifecycleState === "error" &&
    published !== undefined &&
    recordedIndexIsComplete(db, capsuleId)
  ) {
    writeCapsuleState(db, capsuleId, "ready", now);
    return "ready";
  }
  return undefined;
}

function remainingSourceInspections(
  inspections: RunningIndexRecord["inspections"],
  sourceId: KnowledgeSourceId,
): RunningIndexRecord["inspections"] {
  // Undecodable evidence stays fail-closed until all sources have been removed.
  if (inspections == null) return inspections;
  const remaining = inspections.filter((entry) => entry.sourceId !== sourceId);
  return remaining.length === 0 ? undefined : remaining;
}

function forgetRemovedSourceProgress(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  sourceId: KnowledgeSourceId,
  documentIds: ReadonlySet<string>,
): void {
  const { db } = store._internal;
  const record = readRunningIndexRecord(db, capsuleId);
  if (record === undefined) return;
  const { held, withdrawal, inspections, progress, ...rest } = record;
  writeRunningIndexRecord(db, capsuleId, {
    ...rest,
    held: held !== undefined && documentIds.has(held.documentId) ? undefined : held,
    withdrawal:
      withdrawal != null && documentIds.has(withdrawal.documentId) ? undefined : withdrawal,
    inspections: remainingSourceInspections(inspections, sourceId),
    progress: progress?.filter((entry) => !documentIds.has(entry.documentId)),
  });
}

function deleteSourceReading(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  sourceId: KnowledgeSourceId,
): void {
  const { db } = store._internal;
  const documents = listPersistedDocumentsForSource(db, capsuleId, sourceId);
  for (const document of documents) deleteDocumentRow(db, capsuleId, document.id);
  forgetRemovedSourceProgress(store, capsuleId, sourceId, new Set(documents.map(({ id }) => id)));
  deleteConnectorItemFingerprints(store, capsuleId, sourceId);
}

export function removeSourceFromCapsule(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  sourceId: KnowledgeSourceId,
  auditSink?: AuditEventSink,
  options?: {
    readonly keepConnectorApproval?: boolean;
    readonly interruptedJobId?: string | undefined;
  },
): void {
  const db = store._internal.db;
  const occurredAt = store._internal.now();
  const { removed, settled } = inTransaction(db, () => {
    // Verify the (capsule, source) tuple exists. Deleting on a non-matching tuple would
    // silently succeed with 0 changes; we want the caller to learn about typos.
    const probe = db.prepare(SELECT_BY_TUPLE_SQL).get({ c: capsuleId, s: sourceId });
    if (probe === undefined) {
      throw new KnowledgeNotFoundError(
        `Source not found for tuple capsule=${String(capsuleId)} source=${String(sourceId)}`,
      );
    }
    const settled =
      options?.interruptedJobId === undefined
        ? undefined
        : settleInterruptedPodRows(db, capsuleId, options.interruptedJobId, occurredAt);
    deleteSourceReading(store, capsuleId, sourceId);
    const keepsApproval =
      options?.keepConnectorApproval === true &&
      readConnectorSourceMetadata(store, capsuleId, sourceId) !== undefined;
    if (!keepsApproval) {
      deleteConnectorSourceMetadata(store, capsuleId, sourceId);
      db.prepare(DELETE_BY_TUPLE_SQL).run({ c: capsuleId, s: sourceId });
    }
    const updatedState = settleAfterSourceRemoval(store, capsuleId, occurredAt);
    const evidence =
      settled === undefined
        ? undefined
        : {
            jobId: settled.jobId,
            podState: updatedState ?? settled.podState,
            sourceInspectionPending:
              readRunningIndexRecord(db, capsuleId)?.inspections !== undefined,
          };
    return { removed: !keepsApproval, settled: evidence };
  });
  logInterruptedPodSettlement(store, capsuleId, settled);
  if (removed) auditSink?.emit({ kind: "source-removed", capsuleId, sourceId, occurredAt });
}
