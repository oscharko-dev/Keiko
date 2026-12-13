// A learned fact replaces an older fact in one transaction. Reuses the `supersedes` edge,
// the `superseded` status and the closed validity of the human correction path (memory-handlers.ts).

import { randomUUID } from "node:crypto";

import {
  UNCONFIRMED_MEMORY_UPDATE_REASON,
  validateMemoryProvenance,
  validateMemoryStructuredPayload,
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
// details also keep the old end date; a new end date is the change itself. `linked` names the
// messages another live memory also rests on.
export function withRetainedFactState(
  record: MemoryRecord,
  predecessor: MemoryRecord,
  basis: "details-added" | "validity-changed",
  linked: () => ReadonlySet<string> = () => new Set(),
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
    provenance: withCombinedSources(record, predecessor, linked),
  };
}

type DetailSource = NonNullable<MemoryRecord["provenance"]["detailSources"]>[number];

const DETAIL_KEYS = ["comparison", "reason"] as const;

function detailValue(record: MemoryRecord, key: string): string {
  const payload = record.payload;
  if (payload?.kind !== "key-value") return "";
  return payload.entries.find((entry) => entry.key === key)?.value ?? "";
}

// The message a record names for one of its details. A record written before detail sources were
// stored (schema v19) learned its details from the message it was first learned from, so that
// message stands for them (#4684).
function detailSourceOf(record: MemoryRecord, key: string): DetailSource | undefined {
  const stored = record.provenance.detailSources;
  if (stored !== undefined) return stored.find((entry) => entry.detail === key);
  const first = record.provenance.sourceMessageIds?.[0];
  return first === undefined ? undefined : { detail: key, sourceMessageId: first };
}

// The details a decision is said again with, in the order capture writes them.
const STATED_DETAIL_ORDER = ["reason", "comparison"] as const;

function addsDecisionDetails(existing: MemoryRecord, record: MemoryRecord): boolean {
  if (existing.type !== "decision" || record.type !== "decision") return false;
  return DETAIL_KEYS.some((key) => {
    const value = detailValue(record, key);
    return value !== "" && value !== detailValue(existing, key);
  });
}

/**
 * How a repeat of a stored fact changes it: another end date, or for a decision a reason or
 * comparison the stored one lacks or states differently, as capture reads a known decision said
 * again (#4212, #4684). Undefined only confirms it.
 */
export function duplicateChange(
  existing: MemoryRecord,
  record: MemoryRecord,
): "validity-changed" | "details-added" | undefined {
  const end = record.validity.validUntil;
  if (end !== undefined && existing.validity.validUntil !== end) return "validity-changed";
  return addsDecisionDetails(existing, record) ? "details-added" : undefined;
}

/**
 * A decision said again keeps each stored detail it does not state anew, as capture keeps a known
 * decision's details (#4684). Undefined when the Vault would refuse the combined payload, so the
 * repeat does not replace the stored decision and lose a detail.
 */
export function withStoredDetails(
  record: MemoryRecord,
  existing: MemoryRecord,
): MemoryRecord | undefined {
  if (record.type !== "decision" || existing.type !== "decision") return record;
  const details = STATED_DETAIL_ORDER.flatMap((key) => {
    const value = detailValue(record, key) || detailValue(existing, key);
    return value === "" ? [] : [{ key, value }];
  });
  if (details.every(({ key, value }) => detailValue(record, key) === value)) return record;
  const payload = {
    kind: "key-value" as const,
    entries: [{ key: "decision", value: record.body }, ...details],
  };
  return validateMemoryStructuredPayload(payload).ok ? { ...record, payload } : undefined;
}

/**
 * A learned decision names the message each of its details was stated in: the message it was
 * learned from (#4684). A later write of the same decision keeps that message for as long as it
 * keeps the detail. A changed decision is a new statement: capture gives it only the details its own
 * message states, so it rests on its own messages alone and never names the message its
 * predecessor was stated in, which would tie it to the decisions stated together there.
 */
export function withOwnDetailSources(record: MemoryRecord): MemoryRecord {
  const source = record.provenance.sourceMessageIds?.[0];
  const { detailSources: _stale, ...provenance } = record.provenance;
  if (record.type !== "decision" || source === undefined) return { ...record, provenance };
  const detailSources = DETAIL_KEYS.filter((key) => detailValue(record, key) !== "").map(
    (detail) => ({ detail, sourceMessageId: source }),
  );
  if (detailSources.length === 0) return { ...record, provenance };
  return { ...record, provenance: { ...provenance, detailSources } };
}

// The sources of a successor's details: a detail it keeps unchanged keeps the message its
// predecessor names for it, a new one the message it is stated in now.
function successorDetailSources(
  record: MemoryRecord,
  predecessor: MemoryRecord,
): readonly DetailSource[] {
  return DETAIL_KEYS.flatMap((key) => {
    const value = detailValue(record, key);
    if (value === "") return [];
    const kept = value === detailValue(predecessor, key);
    const source = detailSourceOf(kept ? predecessor : record, key);
    return source === undefined ? [] : [{ detail: key, sourceMessageId: source.sourceMessageId }];
  });
}

// The source messages that the provenance contract admits. The message the decision was first
// learned from stays, the message this write rests on stays, and so does each message that
// supplied a detail the record keeps, since it ties the decision to the others stated there
// (#4684). Of the rest the oldest give way first, a message a live companion also rests on last;
// which messages those are is read only when one has to give way. Both lists come from records the
// Vault already validated and a decision names at most two detail sources, so the combined list
// always fits.
function withCombinedSources(
  record: MemoryRecord,
  predecessor: MemoryRecord,
  linked: () => ReadonlySet<string>,
): MemoryRecord["provenance"] {
  const details = successorDetailSources(record, predecessor);
  const { detailSources: _own, ...base } = record.provenance;
  const inherited = predecessor.provenance.sourceMessageIds ?? [];
  const own = base.sourceMessageIds ?? [];
  const reserved = details.map((entry) => entry.sourceMessageId);
  // A reserved message an earlier write already let go of comes back.
  const restored = reserved.filter((id) => !inherited.includes(id));
  const combined = [...inherited, ...restored, ...own];
  const original = combined[0];
  if (original === undefined) return base;
  // A message cited again counts at its newest place, so it is not the first to give way.
  const rest = combined.filter(
    (id, index) => id !== original && combined.lastIndexOf(id) === index,
  );
  const named = details.length === 0 ? {} : { detailSources: details };
  const whole = { ...base, sourceMessageIds: [original, ...rest], ...named };
  if (validateMemoryProvenance(whole).ok) return whole;
  const fixed = new Set([...reserved, ...own]);
  const unfixed = rest.filter((id) => !fixed.has(id));
  const links = linked();
  const droppable = [
    ...unfixed.filter((id) => !links.has(id)),
    ...unfixed.filter((id) => links.has(id)),
  ];
  for (let dropped = 1; dropped <= droppable.length; dropped += 1) {
    const gone = new Set(droppable.slice(0, dropped));
    const sourceMessageIds = [original, ...rest.filter((id) => !gone.has(id))];
    const provenance = { ...base, sourceMessageIds, ...named };
    if (validateMemoryProvenance(provenance).ok) return provenance;
  }
  return base;
}

/**
 * Reads which of a scope's source messages another live decision also rests on, leaving out the
 * excluded memories. A caller that cannot afford a failed read reports it and counts every message
 * as linked, so none gives way before the others.
 */
export type SharedSourceReader = (
  scope: MemoryRecord["scope"],
  sourceMessageIds: readonly string[],
  excludedIds: readonly MemoryId[],
) => ReadonlySet<string>;

function vaultSharedSources(vault: MemoryVaultStore): SharedSourceReader {
  return (scope, sourceMessageIds, excludedIds) =>
    new Set(vault.listSharedSourceMessageIds(scope, sourceMessageIds, excludedIds));
}

// The messages the predecessor rests on that another live decision in the scope also rests on.
function linkedSources(
  readShared: SharedSourceReader,
  record: MemoryRecord,
  predecessor: MemoryRecord,
): () => ReadonlySet<string> {
  return () =>
    readShared(predecessor.scope, predecessor.provenance.sourceMessageIds ?? [], [
      predecessor.id,
      record.id,
    ]);
}

// Replacing a known fact needs the same strength it needed before the review queue was retired.
// We can keep a weaker statement independently at its original confidence.
export function applyLearnedSupersession(
  vault: MemoryVaultStore,
  record: MemoryRecord,
  predecessorId: MemoryId,
  seen: SeenFact | undefined,
  basis?: FactChangeBasis,
  readShared: SharedSourceReader = vaultSharedSources(vault),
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
          linkedSources(readShared, record, predecessor),
        )
      : record;
  return supersedeMemoryFact(vault, successor, predecessor, seen);
}
