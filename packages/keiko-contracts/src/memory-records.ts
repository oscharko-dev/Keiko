// Memory record contracts for the Governed Enterprise Memory Vault (Epic #204, Issue
// #205). Record types and pure operations use caller-supplied values. This contracts leaf
// has no IO, clock reads, randomness or workspace package imports (ADR-0019 direction 1).
//
// Foundational invariants encoded structurally:
//  1. `MemoryRecord.scope` is the discriminated scope coordinate from `MemoryScope`.
//     A record without a concrete scope coordinate cannot be constructed, so two records
//     at "different scopes" are NEVER structurally equal — the discriminator owns identity.
//  2. `MemoryRecord.provenance` is REQUIRED on every durable memory. There is no optional
//     escape hatch. The capture layer (#207) MUST attach provenance before the record can
//     be persisted.
//  3. `MemoryRecord.sensitivity` lives on the provenance envelope because sensitivity is
//     intrinsic to the SOURCE of the memory, not a downstream label. A record cannot be
//     re-classified by mutating a separate field; sensitivity changes require a
//     supersession.
//  4. Timestamps are epoch milliseconds (number). JSON-friendly and Date-free so the type
//     surface is browser-safe and round-trip-stable.

import type {
  ConversationId,
  EvidenceManifestId,
  MemoryEdgeId,
  MemoryEdgeKind,
  MemoryId,
  MemoryScope,
  MemorySensitivity,
  MemorySourceKind,
  MemoryStatus,
  MemoryType,
  WorkflowRunId,
} from "./memory-contracts.js";
import { isUnitInterval } from "./memory-internal.js";

// ─── Model identity (completion model, not embedding model) ───────────────────
// When a memory was authored or transformed with model assistance (e.g. a consolidation
// pass that merged two episodic records into one semantic fact), the model identity is
// pinned here so a future re-validation can reason about model-version drift.
//
// Distinct from `EmbeddingModelIdentity` (local-knowledge): no vector fields. A memory
// record may still be later embedded by the retrieval layer (#210) — that embedding-model
// identity belongs to the retrieval index, not to the memory itself.
export interface MemoryModelIdentity {
  readonly provider: string;
  readonly modelId: string;
  readonly modelRevision?: string;
}

// ─── Provenance ───────────────────────────────────────────────────────────────
// Every durable memory carries one of these. The capture layer attaches it; consolidation
// merges them when collapsing records; audit reads it; retrieval never strips it.
//
// `confidence` is a calibrated [0, 1] number. The validator rejects NaN, Infinity, and
// out-of-range values so downstream rankers can multiply confidences without checking.
//
// `capturedAt` is epoch ms. A separate `validityInterval` on the record (below) describes
// when the FACT is valid; `capturedAt` describes when the OBSERVATION was made. Conflating
// these is the most common modeling mistake in temporally-aware memory systems; the names
// are deliberate so a reader is forced to disambiguate.
export const MEMORY_LEARNING_SURFACES = [
  "plain",
  "knowledge-pod",
  "connected-folder",
  "hybrid",
  "tool",
  "attachment",
  "voice",
  "coding",
  "editor-context",
  "git-description",
  "workflow",
] as const;

export const MEMORY_FACT_KINDS = ["lasting", "event", "plan", "state"] as const;
export type MemoryFactKind = (typeof MEMORY_FACT_KINDS)[number];

export interface MemoryProvenance {
  /** The learner's classification. Explicit and historical records may have none. */
  readonly kind?: MemoryFactKind;
  readonly sourceKind: MemorySourceKind;
  readonly sourceSurface?: (typeof MEMORY_LEARNING_SURFACES)[number];
  readonly sourceConversationId?: ConversationId;
  readonly sourceWorkflowRunId?: WorkflowRunId;
  readonly sourceEvidenceManifestId?: EvidenceManifestId;
  readonly capturedAt: number;
  readonly modelIdentity?: MemoryModelIdentity;
  readonly confidence: number;
  readonly sensitivity: MemorySensitivity;
  // Optional free-form rationale the reviewer or capture heuristic wrote when proposing
  // the memory. Bounded length is enforced at the validator boundary; the type only pins
  // the shape. Carrying rationale here (and NOT inside `body`) keeps the searchable body
  // free of meta-commentary.
  readonly captureRationale?: string;
  // The person's exact words a learned fact rests on, and the turns they came from. The body is
  // normalized; this is what validation checked and what a person can be shown.
  readonly evidenceSpan?: string;
  readonly sourceMessageIds?: readonly string[];
}

// ─── Validity interval ────────────────────────────────────────────────────────
// `validFrom` is when the underlying fact began holding; `validUntil` is when it stops.
// Both are epoch ms. `validUntil: undefined` means "no scheduled expiry" — the retrieval
// and consolidation layers MAY still flag the memory as stale via the
// `staleReason` field on the record (e.g. when its source workflow was rejected).
export interface MemoryValidityInterval {
  readonly validFrom: number;
  readonly validUntil?: number;
}

// ─── Retention hint ───────────────────────────────────────────────────────────
// Optional signal from capture or consolidation to the retention/forgetting layer (#214).
// `policyKey` is an opaque string keyed against the retention policy table the privacy
// layer maintains; this contract pins only the carrier shape so policy evolution does not
// require a contract version bump.
export interface MemoryRetentionHint {
  readonly policyKey: string;
  readonly retainUntil?: number;
  readonly notes?: string;
}

// A standing fact about the person (role, language, a standing constraint): it does not decay by
// recency and changes only through supersession, forgetting, pinning and unpinning. Capture sets
// it; the standing profile reads it (#4228).
export const STANDING_FACT_RETENTION_POLICY_KEY = "standing";
// The candidate query and the final profile selector apply the same exclusion, even to pins.
export const NON_STANDING_FACT_KIND: MemoryFactKind = "event";

// ─── Memory record ────────────────────────────────────────────────────────────
// The central durable contract. Distinguished from chat history (transient, no
// provenance), connected-context KnowledgeCapsules (document-derived, no
// scope-coordinate, no status lifecycle), and local-knowledge records (document chunks,
// no provenance.confidence) by the combination of (scope coordinate + provenance +
// status). The discriminator helper `isMemoryRecord` in memory-record-validation.ts pins
// this distinction at runtime; the structural shape pins it at compile time.
export interface MemoryRecord {
  readonly id: MemoryId;
  readonly schemaVersion: "1";
  readonly scope: MemoryScope;
  readonly type: MemoryType;
  // The substantive content of the memory. Free-form short string (length budget enforced
  // by the validator). Sensitive content is governed by `provenance.sensitivity`; the
  // capture layer is responsible for keeping the body within the sensitivity contract.
  readonly body: string;
  // Optional structured payload. Discriminated by `payload.kind` so future structured
  // memory types (e.g. tabular preference grids) can be added without widening `body`.
  // Kept narrow at this layer: only "string-list" and "key-value" are pinned; richer
  // payloads are deferred to a future contract version.
  readonly payload?: MemoryStructuredPayload;
  readonly provenance: MemoryProvenance;
  readonly validity: MemoryValidityInterval;
  readonly status: MemoryStatus;
  readonly pinned: boolean;
  // Optional reason a memory is currently flagged as stale (set by consolidation or
  // conflict resolution). Independent of the validity interval: a memory can still be
  // within `validFrom..validUntil` and yet be flagged stale (e.g. its source workflow was
  // later marked invalid). Retrieval is expected to deprioritize stale records.
  readonly staleReason?: string;
  readonly retentionHint?: MemoryRetentionHint;
  // Optional human-readable tags. The validator rejects NUL bytes and empty entries.
  readonly tags: readonly string[];
  readonly createdAt: number;
  readonly updatedAt: number;
}

// Body-free state captured by a mutation owner before it updates a durable record. Event consumers
// use it to classify transitions without consulting process-local state that can be stale after a
// restart or concurrent write.
export type MemoryUpdatePreImage = Pick<MemoryRecord, "id" | "status" | "pinned">;

// ─── Structured payload ───────────────────────────────────────────────────────
// Discriminated union so future kinds (e.g. "key-value-typed", "ordered-rule-set") can be
// added without breaking existing readers. Each kind carries only the fields it needs.
export type MemoryStructuredPayload =
  | {
      readonly kind: "string-list";
      readonly items: readonly string[];
    }
  | {
      readonly kind: "key-value";
      readonly entries: readonly { readonly key: string; readonly value: string }[];
    };

export type MemoryStructuredPayloadKind = MemoryStructuredPayload["kind"];

export const MEMORY_STRUCTURED_PAYLOAD_KINDS: readonly MemoryStructuredPayloadKind[] = [
  "string-list",
  "key-value",
] as const;

// ─── Edges between records ────────────────────────────────────────────────────
// Edges live in their own table at the storage layer (#206). At this contract layer they
// are first-class so retrieval (#210) and consolidation (#208) can reason about the graph
// without dipping into storage-internal shapes.
//
// `provenanceSummary` is an optional short string the consolidation or conflict-resolution
// layer attaches when emitting the edge. It is intentionally NOT a full `MemoryProvenance`:
// edges inherit lineage from their endpoint records, so duplicating the full envelope
// would invite drift.
export interface MemoryEdge {
  readonly id: MemoryEdgeId;
  readonly schemaVersion: "1";
  readonly fromMemoryId: MemoryId;
  readonly toMemoryId: MemoryId;
  readonly kind: MemoryEdgeKind;
  readonly createdAt: number;
  readonly confidence?: number;
  readonly provenanceSummary?: string;
}

// Keiko's own record tag (#4228): the person unpinned the fact, so it stays out of the standing
// profile until pinned again. It is not the person's label; surfaces hide it and edits keep it.
export const PROFILE_EXCLUDED_MEMORY_TAG = "profile:excluded";

export const UNCONFIRMED_MEMORY_UPDATE_REASON =
  "A learned update was too weak to replace the earlier value.";

export function isUnconfirmedMemoryUpdate(record: MemoryRecord): boolean {
  return !record.pinned && record.staleReason === UNCONFIRMED_MEMORY_UPDATE_REASON;
}

// The reason a value the person corrected keeps: it was wrong, never true, so it stays as history
// in the memory window but never reaches an answer as an earlier value of the fact.
export const CORRECTED_MEMORY_REASON = "The person corrected this memory.";

export function isCorrectedMemoryValue(record: MemoryRecord): boolean {
  return record.staleReason === CORRECTED_MEMORY_REASON;
}

/**
 * The words a memory is found by: the statement it keeps and, for a learned fact, the person's own
 * words that prove it (#4205 build step 1). A learned fact stores the model's statement, so a
 * question or a forget in the person's words still finds it.
 */
export function memoryWordsText(record: Pick<MemoryRecord, "body" | "provenance">): string {
  const evidence = record.provenance.evidenceSpan?.trim() ?? "";
  return evidence.length === 0 || evidence === record.body.trim()
    ? record.body
    : `${record.body}\n${evidence}`;
}

/** The tags a person sees and edits: Keiko's own tags are left out. */
export function personMemoryTags(tags: readonly string[]): readonly string[] {
  return tags.filter((tag) => tag !== PROFILE_EXCLUDED_MEMORY_TAG);
}

export type MemorySuppressionReason =
  Exclude<MemoryStatus, "accepted" | "superseded"> | "not-yet-valid" | "stale-low-confidence";

export interface MemorySuppressionResult {
  readonly suppressed: boolean;
  readonly reason?: MemorySuppressionReason;
}

const NOT_SUPPRESSED: MemorySuppressionResult = Object.freeze({ suppressed: false });

function unsupportedMemoryStatus(_status: never): never {
  throw new Error("Unsupported memory status");
}

function suppressionByStatus(status: MemoryStatus): MemorySuppressionResult | undefined {
  switch (status) {
    case "archived":
    case "forgotten":
    case "conflicted":
    case "rejected":
    case "expired":
    case "proposed":
      return { suppressed: true, reason: status };
    case "accepted":
    case "superseded":
      return undefined;
    default:
      return unsupportedMemoryStatus(status);
  }
}

/**
 * Whether a record in this status can ever reach recall: only `accepted`, and `superseded` history
 * when a caller asks for it. Every other status is suppressed by status alone, so a bounded read
 * asks for these statuses at the query and no unrecallable row takes a place in its window.
 */
export function isMemoryStatusRecallable(status: MemoryStatus): boolean {
  return suppressionByStatus(status) === undefined;
}

/** Returns no decision for an invalid threshold so each caller can report its own domain error. */
export function evaluateMemorySuppression(
  record: MemoryRecord,
  nowMs: number,
  staleConfidenceThreshold: number,
): MemorySuppressionResult | undefined {
  if (!isUnitInterval(staleConfidenceThreshold)) return undefined;
  const byStatus = suppressionByStatus(record.status);
  if (byStatus !== undefined) return byStatus;
  if (record.status === "accepted" && isUnconfirmedMemoryUpdate(record)) {
    return { suppressed: true, reason: "stale-low-confidence" };
  }
  if (nowMs < record.validity.validFrom) return { suppressed: true, reason: "not-yet-valid" };
  if (record.validity.validUntil === undefined || record.validity.validUntil > nowMs) {
    return record.provenance.confidence > staleConfidenceThreshold
      ? NOT_SUPPRESSED
      : { suppressed: true, reason: "stale-low-confidence" };
  }
  return { suppressed: true, reason: "expired" };
}
