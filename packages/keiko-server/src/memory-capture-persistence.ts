import type { MemoryRecord } from "@oscharko-dev/keiko-contracts/memory";
import { memoryBodySuppressionHash, type MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";
import { canonicalise } from "@oscharko-dev/keiko-security";

export interface PersistedCapturedMemory {
  readonly memory: MemoryRecord;
  readonly inserted: boolean;
}

function memoryCaptureProjection(record: MemoryRecord): string {
  const { sourceSurface: _sourceSurface, ...provenance } = record.provenance;
  return canonicalise({
    schemaVersion: record.schemaVersion,
    scope: record.scope,
    type: record.type,
    body: record.body,
    payload: record.payload ?? null,
    provenance: { ...provenance, capturedAt: 0 },
    validity: { ...record.validity, validFrom: 0 },
    pinned: record.pinned,
    staleReason: record.staleReason ?? null,
    retentionHint: record.retentionHint ?? null,
    tags: record.tags,
  });
}

function reusableScopedMemory(
  vault: MemoryVaultStore,
  record: MemoryRecord,
): MemoryRecord | undefined {
  const bodyHash = memoryBodySuppressionHash(record.body);
  return vault
    .listMemoriesByScope(record.scope, {
      status: ["accepted"],
      includeExpired: true,
    })
    .find(
      (existing) =>
        memoryBodySuppressionHash(existing.body) === bodyHash &&
        memoryCaptureProjection(existing) === memoryCaptureProjection(record),
    );
}

// The canonical id names one captured statement. After capture the person may pin, retag,
// reclassify or correct it in the memory window, so a replay of the same turn compares only what
// the statement was, never those later decisions. The caller sees a corrected (superseded) record
// as already settled and offers nothing.
function canonicalCaptureIdentity(record: MemoryRecord): string {
  const {
    sourceSurface: _sourceSurface,
    sensitivity: _sensitivity,
    capturedAt: _capturedAt,
    ...provenance
  } = record.provenance;
  return canonicalise({
    schemaVersion: record.schemaVersion,
    scope: record.scope,
    type: record.type,
    body: record.body,
    payload: record.payload ?? null,
    provenance,
  });
}

function insertOrReuseCanonicalMemory(
  vault: MemoryVaultStore,
  record: MemoryRecord,
): PersistedCapturedMemory {
  const existingById = vault.getMemory(record.id);
  if (
    existingById !== undefined &&
    canonicalCaptureIdentity(existingById) !== canonicalCaptureIdentity(record)
  ) {
    throw new Error("Canonical memory capture conflicted.");
  }
  const existing = existingById ?? reusableScopedMemory(vault, record);
  return existing === undefined
    ? { memory: vault.insertMemory(record), inserted: true }
    : { memory: existing, inserted: false };
}

// The same statement said again, in the same words: it confirms what is there. Rejected and forgotten
// bodies are not here; they stay with the suppression checks.
export function confirmRestatedMemory(
  vault: MemoryVaultStore,
  record: MemoryRecord,
): PersistedCapturedMemory | undefined {
  const bodyHash = memoryBodySuppressionHash(record.body);
  const existing = vault
    .listMemoriesByScope(record.scope, {
      status: ["accepted"],
      nowMs: record.updatedAt,
    })
    .find((memory) => memoryBodySuppressionHash(memory.body) === bodyHash);
  return existing === undefined ? undefined : confirmExistingMemory(vault, existing, record);
}

function confirmExistingMemory(
  vault: MemoryVaultStore,
  existing: MemoryRecord,
  record: MemoryRecord,
): PersistedCapturedMemory {
  vault.recordAccess([existing.id], record.updatedAt, record.provenance.sourceConversationId);
  return { memory: existing, inserted: false };
}

export function persistCapturedMemory(
  vault: MemoryVaultStore,
  candidate: MemoryRecord,
  canonicalCapture: boolean,
): PersistedCapturedMemory {
  if (candidate.status !== "accepted")
    throw new Error("Memory capture must be accepted before storing.");
  if (canonicalCapture) return insertOrReuseCanonicalMemory(vault, candidate);
  return { memory: vault.insertMemory(candidate), inserted: true };
}
