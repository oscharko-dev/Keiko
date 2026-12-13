// A learned fact replaces an older fact in one transaction. Reuses the `supersedes` edge,
// the `superseded` status and the closed validity of the human correction path (memory-handlers.ts).

import { randomUUID } from "node:crypto";

import {
  UNCONFIRMED_MEMORY_UPDATE_REASON,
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
import type { MemoryGraphPrecondition, MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";

import { exactCaptureSuppressionReason } from "./memory-suppression.js";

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

// A successor that restates its predecessor with only another end date is the same fact: it keeps
// the person's pin. In the same conversation it also keeps what the predecessor carried beyond its
// words: a decision's reason, with the decision's words as the successor states them, and the
// messages it rests on, so forgetting any of them, or the conversation, still finds it (#4697). A
// reason the person forgot or rejected is never carried on.
function restatedRecord(
  vault: MemoryVaultStore,
  record: MemoryRecord,
  predecessor: MemoryRecord,
): MemoryRecord {
  const pinned = { ...record, pinned: record.pinned || predecessor.pinned };
  const sameConversation =
    predecessor.provenance.sourceConversationId === record.provenance.sourceConversationId;
  return sameConversation ? withPredecessorContext(vault, pinned, predecessor) : pinned;
}

function withPredecessorContext(
  vault: MemoryVaultStore,
  record: MemoryRecord,
  predecessor: MemoryRecord,
): MemoryRecord {
  const payload = record.payload ?? inheritedPayload(vault, record, predecessor);
  const sources = [
    ...new Set([
      ...(predecessor.provenance.sourceMessageIds ?? []),
      ...(record.provenance.sourceMessageIds ?? []),
    ]),
  ];
  return {
    ...record,
    ...(payload === undefined ? {} : { payload }),
    provenance: {
      ...record.provenance,
      ...(sources.length === 0 ? {} : { sourceMessageIds: sources }),
    },
  };
}

function inheritedPayload(
  vault: MemoryVaultStore,
  record: MemoryRecord,
  predecessor: MemoryRecord,
): MemoryRecord["payload"] {
  const earlier = predecessor.payload;
  if (earlier?.kind !== "key-value") return earlier;
  const reason = earlier.entries.find((entry) => entry.key === "reason")?.value;
  const refused =
    reason !== undefined &&
    exactCaptureSuppressionReason(vault, { ...record, body: reason }) !== null;
  if (refused) return undefined;
  return {
    ...earlier,
    entries: earlier.entries.map((entry) =>
      entry.key === "decision" ? { ...entry, value: record.body } : entry,
    ),
  };
}

export interface SupersessionOptions {
  // The successor states the same fact with another end date.
  readonly restates?: boolean;
}

export function supersedeMemoryFact(
  vault: MemoryVaultStore,
  record: MemoryRecord,
  predecessor: MemoryRecord,
  seen: SeenFact,
  reason = LEARNED_SUPERSESSION_REASON,
  options: SupersessionOptions = {},
): LearnedSupersession {
  const nowMs = record.createdAt;
  const validity = supersededValidity(predecessor, nowMs);
  const edgeId = randomUUID() as MemoryEdgeId;
  const restated = options.restates === true ? restatedRecord(vault, record, predecessor) : record;
  // The new fact takes the old one's place in the standing profile, or its removal from it.
  const successor = { ...restated, ...standingProfileSuccession(predecessor, restated) };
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
          // A restatement takes the pin over, so the person unpins the one decision they see.
          ...(options.restates === true && predecessor.pinned ? { pinned: false } : {}),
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

// Replacing a known fact needs the same strength it needed before the review queue was retired.
// We can keep a weaker statement independently at its original confidence.
export function applyLearnedSupersession(
  vault: MemoryVaultStore,
  record: MemoryRecord,
  predecessorId: MemoryId,
  seen: SeenFact | undefined,
  options: SupersessionOptions = {},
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
  return supersedeMemoryFact(
    vault,
    record,
    predecessor,
    seen,
    LEARNED_SUPERSESSION_REASON,
    options,
  );
}
