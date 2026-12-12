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
  reserved: readonly string[] = [],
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
    provenance: withCombinedSources(record, predecessor, reserved),
  };
}

// The source messages that the provenance contract admits. The message the decision was first
// learned from stays, and so does each message that supplied a detail the record keeps, since it
// ties the decision to the others stated there (#4684); of the rest the oldest give way first. Both
// lists come from records the Vault already validated, so only their combined count can fail.
function withCombinedSources(
  record: MemoryRecord,
  predecessor: MemoryRecord,
  reserved: readonly string[],
): MemoryRecord["provenance"] {
  const inherited = predecessor.provenance.sourceMessageIds ?? [];
  // A reserved message an earlier write already let go of comes back.
  const restored = reserved.filter((id) => !inherited.includes(id));
  const combined = [...inherited, ...restored, ...(record.provenance.sourceMessageIds ?? [])];
  const original = combined[0];
  // A message cited again counts at its newest place, so it is not the first to give way.
  const rest = combined.filter(
    (id, index) => id !== original && combined.lastIndexOf(id) === index,
  );
  if (original === undefined) return record.provenance;
  const kept = new Set(reserved);
  const droppable = rest.filter((id) => !kept.has(id));
  for (let dropped = 0; dropped <= droppable.length; dropped += 1) {
    const gone = new Set(droppable.slice(0, dropped));
    const sourceMessageIds = [original, ...rest.filter((id) => !gone.has(id))];
    const provenance = { ...record.provenance, sourceMessageIds };
    if (validateMemoryProvenance(provenance).ok) return provenance;
  }
  return record.provenance;
}

const DETAIL_KEYS = ["comparison", "reason"] as const;
// A lineage is short; the bound only stops a damaged graph from looping.
const LINEAGE_STEPS_MAX = 64;

function detailValue(record: MemoryRecord, key: string): string {
  const payload = record.payload;
  if (payload?.kind !== "key-value") return "";
  return payload.entries.find((entry) => entry.key === key)?.value ?? "";
}

function supersededParent(vault: MemoryVaultStore, record: MemoryRecord): MemoryRecord | undefined {
  const edge = vault
    .listIncomingEdges(record.id)
    .find((candidate) => candidate.kind === "supersedes");
  const parent = edge === undefined ? undefined : vault.getMemory(edge.fromMemoryId);
  // A lineage never crosses scopes, so a predecessor elsewhere ends the walk.
  return parent !== undefined && JSON.stringify(parent.scope) === JSON.stringify(record.scope)
    ? parent
    : undefined;
}

// The message that first stated a detail the lineage still carries: the message the oldest record
// in an unbroken run with that value was created from. That is the first of its sources no earlier
// record carries, since a write keeps its predecessors' sources ahead of its own and a message the
// decision was later said again in only joins at the end (#4684).
function introducingSource(
  vault: MemoryVaultStore,
  start: MemoryRecord,
  key: string,
  value: string,
): string | undefined {
  let current = start;
  let parent = supersededParent(vault, current);
  let steps = 0;
  while (parent !== undefined && detailValue(parent, key) === value && steps < LINEAGE_STEPS_MAX) {
    current = parent;
    parent = supersededParent(vault, current);
    steps += 1;
  }
  const earlier = ancestorSources(vault, parent, LINEAGE_STEPS_MAX - steps);
  return current.provenance.sourceMessageIds?.find((id) => !earlier.has(id));
}

// Every source of a record and of the records it replaced.
function ancestorSources(
  vault: MemoryVaultStore,
  first: MemoryRecord | undefined,
  steps: number,
): ReadonlySet<string> {
  const sources = new Set<string>();
  let record = first;
  for (let step = 0; record !== undefined && step < steps; step += 1) {
    for (const id of record.provenance.sourceMessageIds ?? []) sources.add(id);
    record = supersededParent(vault, record);
  }
  return sources;
}

// The sources of the details a successor keeps unchanged from its predecessor.
function retainedDetailSources(
  vault: MemoryVaultStore,
  record: MemoryRecord,
  predecessor: MemoryRecord,
): readonly string[] {
  return DETAIL_KEYS.flatMap((key) => {
    const value = detailValue(record, key);
    if (value === "" || value !== detailValue(predecessor, key)) return [];
    const source = introducingSource(vault, predecessor, key, value);
    return source === undefined ? [] : [source];
  });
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
      ? withRetainedFactState(
          record,
          predecessor,
          basis,
          retainedDetailSources(vault, record, predecessor),
        )
      : record;
  return supersedeMemoryFact(vault, successor, predecessor, seen);
}
