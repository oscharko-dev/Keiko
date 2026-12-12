// A learned fact replaces an older fact in one transaction. Reuses the `supersedes` edge,
// the `superseded` status and the closed validity of the human correction path (memory-handlers.ts).

import { randomUUID } from "node:crypto";

import {
  UNCONFIRMED_MEMORY_UPDATE_REASON,
  validateMemoryProvenance,
  type MemoryEdgeId,
  type MemoryId,
  type MemoryRecord,
} from "@oscharko-dev/keiko-contracts/memory";
import {
  effectiveStrength,
  MEMORY_MAINTENANCE_DEFAULTS,
  supersededValidity,
} from "@oscharko-dev/keiko-memory-governance";
import { standingProfileSuccession } from "@oscharko-dev/keiko-memory-retrieval";
import type { FactChangeBasis } from "@oscharko-dev/keiko-memory-capture";
import type { MemoryGraphPrecondition, MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";

const LEARNED_SUPERSESSION_REASON = "A newer statement by the person replaced this fact.";

export interface LearnedSupersession {
  readonly record: MemoryRecord;
  // The fact it replaced, if it still existed when the transaction ran.
  readonly superseded?: MemoryRecord;
  readonly edgeId?: MemoryEdgeId;
}

// How a stored fact stood when the learner read it, before the model call. The capture runs in the
// background, so the person may rewrite or decide on that fact meanwhile; a replacement is checked
// against this, never against a fresh read taken just before the write.
export interface SeenFact {
  readonly status: MemoryRecord["status"];
  readonly updatedAt: number;
}

// Only what Keiko learned gives way: what the person stated or rewrote stays until they change it.
export function isReplaceable(record: MemoryRecord | undefined): record is MemoryRecord {
  return record?.status === "accepted" && record.provenance.evidenceSpan !== undefined;
}

function unchangedSince(predecessor: MemoryRecord, seen: SeenFact): MemoryGraphPrecondition {
  return { id: predecessor.id, expectedStatus: seen.status, expectedUpdatedAt: seen.updatedAt };
}

export function supersedeMemoryFact(
  vault: MemoryVaultStore,
  record: MemoryRecord,
  predecessor: MemoryRecord,
  seen: SeenFact,
  reason = LEARNED_SUPERSESSION_REASON,
): LearnedSupersession {
  const nowMs = record.createdAt;
  const validity = supersededValidity(predecessor, nowMs);
  const edgeId = randomUUID() as MemoryEdgeId;
  // The new fact takes the old one's place in the standing profile, or its removal from it.
  const successor = { ...record, ...standingProfileSuccession(predecessor, record) };
  const mutation = vault.applyGraphMutation({
    preconditions: [unchangedSince(predecessor, seen)],
    inserts: [successor],
    updates: [
      {
        id: predecessor.id,
        patch: {
          status: "superseded",
          staleReason: reason,
          ...(validity === null ? {} : { validity }),
        },
        nowMs,
        expectedStatus: seen.status,
        expectedUpdatedAt: seen.updatedAt,
      },
    ],
    edges: [
      {
        id: edgeId,
        schemaVersion: "1",
        fromMemoryId: predecessor.id,
        toMemoryId: record.id,
        kind: "supersedes",
        createdAt: nowMs,
        provenanceSummary: reason,
      },
    ],
  });
  const inserted = mutation.inserted[0] ?? successor;
  const superseded = mutation.memories[0] ?? predecessor;
  return { record: inserted, superseded, edgeId };
}

// A fact restated with a new end date or, for a decision, a reason or comparison it lacked is
// still the same fact: it keeps its pin and tags and the messages it came from (#4684). Only new
// details also keep the old end date; a new end date is the change itself.
export function withRetainedFactState(
  record: MemoryRecord,
  predecessor: MemoryRecord,
  basis: "details-added" | "validity-changed",
): MemoryRecord {
  const validUntil =
    basis === "details-added"
      ? (record.validity.validUntil ?? predecessor.validity.validUntil)
      : record.validity.validUntil;
  const keepsEnd = validUntil !== undefined && validUntil > record.validity.validFrom;
  // Learned records carry no tags of their own, so the person's tags move over unchanged.
  const tags = record.tags.length === 0 ? predecessor.tags : record.tags;
  return {
    ...record,
    pinned: record.pinned || predecessor.pinned,
    tags,
    ...(keepsEnd ? { validity: { ...record.validity, validUntil } } : {}),
    provenance: withCombinedSources(record, predecessor),
  };
}

// The source messages that the provenance contract admits. The message the decision was first
// learned from stays, since it carries the comparison stated with it and ties the decision to the
// others stated there (#4684); after it the oldest give way first. Both lists come from records the
// Vault already validated, so only their combined count can fail.
function withCombinedSources(
  record: MemoryRecord,
  predecessor: MemoryRecord,
): MemoryRecord["provenance"] {
  const combined = [
    ...(predecessor.provenance.sourceMessageIds ?? []),
    ...(record.provenance.sourceMessageIds ?? []),
  ];
  const original = combined[0];
  // A message cited again counts at its newest place, so it is not the first to give way.
  const rest = combined.filter(
    (id, index) => id !== original && combined.lastIndexOf(id) === index,
  );
  if (original === undefined) return record.provenance;
  for (let dropped = 0; dropped <= rest.length; dropped += 1) {
    const sourceMessageIds = [original, ...rest.slice(dropped)];
    const provenance = { ...record.provenance, sourceMessageIds };
    if (validateMemoryProvenance(provenance).ok) return provenance;
  }
  return record.provenance;
}

// Replacing a known fact needs the same strength it needed before the review queue was retired.
// We can keep a weaker statement independently at its original confidence.
export function applyLearnedSupersession(
  vault: MemoryVaultStore,
  record: MemoryRecord,
  predecessorId: MemoryId,
  seen: SeenFact | undefined,
  basis?: FactChangeBasis,
): LearnedSupersession {
  const predecessor = vault.getMemory(predecessorId);
  if (seen === undefined || !isReplaceable(predecessor)) {
    return { record: vault.insertMemory(record) };
  }
  const strength = effectiveStrength(record, undefined, record.createdAt);
  if (strength < MEMORY_MAINTENANCE_DEFAULTS.promoteStrength) {
    return {
      record: vault.insertMemory({ ...record, staleReason: UNCONFIRMED_MEMORY_UPDATE_REASON }),
    };
  }
  const successor =
    basis === "details-added" || basis === "validity-changed"
      ? withRetainedFactState(record, predecessor, basis)
      : record;
  return supersedeMemoryFact(vault, successor, predecessor, seen);
}
