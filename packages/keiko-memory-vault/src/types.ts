// Public port + supporting types for the memory vault. Package-local types (tombstone, embedding
// I/O, event union) live here so downstream packages compose them through the barrel without
// having to know the SQLite encoding.

import type {
  MemoryEdge,
  MemoryEdgeId,
  MemoryId,
  MemoryRecord,
  MemoryReviewerId,
  MemoryScope,
  MemoryScopeKind,
  MemorySensitivity,
  MemoryStatus,
  MemoryType,
  MemoryUpdatePreImage,
  MemoryValidityInterval,
  UserId,
} from "@oscharko-dev/keiko-contracts/memory";
import type { MemoryContentCipher } from "./cipher.js";
import type {
  MemoryAccessStat,
  MemoryConfirmationPosition,
  MemoryConversationTouch,
} from "./access.js";

export type { MemoryAccessStat, MemoryConversationTouch } from "./access.js";
export type { MemoryUpdatePreImage } from "@oscharko-dev/keiko-contracts/memory";

export interface ForgetTombstoneRefusalOptions {
  /** The person's own statement: tombstones an unattended pass left do not refuse it. */
  readonly personOnly?: boolean;
}

export type MemoryEmbeddingMetric = "cosine" | "euclidean" | "dot";

export interface MemoryEmbeddingInput {
  readonly provider: string;
  readonly modelId: string;
  readonly modelRevision?: string;
  readonly metric: MemoryEmbeddingMetric;
  readonly vector: Float32Array;
}

export interface MemoryEmbeddingRow {
  readonly memoryId: MemoryId;
  readonly provider: string;
  readonly modelId: string;
  readonly modelRevision?: string;
  readonly dimensions: number;
  readonly metric: MemoryEmbeddingMetric;
  readonly vector: Float32Array;
  readonly createdAt: number;
}

export interface MemoryTombstone {
  readonly id: string;
  readonly memoryId: MemoryId;
  readonly scopeKind: MemoryScopeKind;
  readonly scopeCoordinate: string;
  readonly type: MemoryType;
  readonly forgottenAt: number;
  readonly forgetterSurface: string;
  readonly bodyHash?: string;
  // The keyed fingerprint of the person's words a learned fact rested on (v19).
  readonly evidenceHash?: string;
  readonly reviewerId?: MemoryReviewerId;
  readonly originalStatus?: MemoryStatus;
  readonly reason?: string;
}

export interface MemoryTombstoneCursor {
  readonly forgottenAt: number;
  readonly id: string;
}

// Tombstone ids are the table's global primary key, so `(forgottenAt, id)` is a complete and
// compact cross-scope keyset cursor. Keeping authorization-scope coordinates out of the opaque
// continuation token also guarantees that long, valid workspace paths round-trip through the BFF.
export type MemoryTombstoneLedgerCursor = MemoryTombstoneCursor;

export interface MemoryTombstonePage {
  readonly tombstones: readonly MemoryTombstone[];
  readonly total: number;
}

export interface MemoryMetadata {
  readonly id: MemoryId;
  readonly schemaVersion: "1";
  readonly scope: MemoryScope;
  readonly type: MemoryType;
  readonly status: MemoryStatus;
  readonly sensitivity: MemorySensitivity;
  readonly pinned: boolean;
  readonly confidence: number;
  readonly validity: MemoryValidityInterval;
  readonly createdAt: number;
  readonly updatedAt: number;
}

// Mutating-call event union for the optional onMemoryEvent callback. #214 wires the audit ledger
// here later; #206 only forwards the event after a successful commit.
export type MemoryEvent =
  | { readonly kind: "memory:inserted"; readonly record: MemoryRecord }
  | {
      readonly kind: "memory:updated";
      readonly record: MemoryRecord;
      // Optional only for compatibility with pre-image-free external adapters. The vault itself
      // always emits it, and the audit bridge degrades conservatively when it is absent.
      readonly previous?: MemoryUpdatePreImage;
    }
  | {
      readonly kind: "memory:deleted";
      readonly memoryId: MemoryId;
      readonly scope: MemoryScope;
      readonly tombstoned: boolean;
    }
  | { readonly kind: "memory:tombstoned"; readonly tombstone: MemoryTombstone }
  | { readonly kind: "edge:inserted"; readonly edge: MemoryEdge }
  | { readonly kind: "edge:deleted"; readonly edgeId: MemoryEdgeId }
  | {
      readonly kind: "embedding:upserted";
      readonly memoryId: MemoryId;
      readonly provider: string;
      readonly modelId: string;
    }
  | { readonly kind: "embedding:deleted"; readonly memoryId: MemoryId };

export type MemoryUpdatePatch = Partial<
  Omit<MemoryRecord, "id" | "schemaVersion" | "scope" | "createdAt">
>;

export interface MemoryBatchUpdate {
  readonly id: MemoryId;
  readonly patch: MemoryUpdatePatch;
  readonly nowMs: number;
  readonly expectedStatus?: MemoryStatus;
  readonly expectedUpdatedAt?: number;
}

export interface MemoryGraphMutation {
  readonly preconditions?: readonly MemoryGraphPrecondition[];
  // Records that join the graph in the same transaction, before its updates and edges.
  readonly inserts?: readonly MemoryRecord[];
  readonly updates: readonly MemoryBatchUpdate[];
  readonly edges: readonly MemoryEdge[];
}

export interface MemoryGraphPrecondition {
  readonly id: MemoryId;
  readonly expectedStatus: MemoryStatus;
  readonly expectedUpdatedAt: number;
}

export interface MemoryGraphMutationResult {
  readonly inserted: readonly MemoryRecord[];
  readonly memories: readonly MemoryRecord[];
  readonly edges: readonly MemoryEdge[];
}

export interface MemoryBatchDelete {
  readonly id: MemoryId;
  readonly expected?: Pick<MemoryRecord, "scope" | "status" | "updatedAt">;
  readonly options: DeleteMemoryOptions;
}

export interface MemoryDeleteResult {
  readonly memoryId: MemoryId;
  readonly scope: MemoryScope;
  readonly tombstone: MemoryTombstone | undefined;
}

export interface BodyLookupOptions extends ListMemoriesOptions {
  readonly alsoEvidence?: boolean;
}

export interface ListMemoriesOptions {
  /** Records whose persisted source message IDs contain this exact message. */
  readonly sourceMessageId?: string;
  readonly sensitivity?: readonly MemorySensitivity[];
  readonly type?: readonly MemoryType[];
  readonly status?: readonly MemoryStatus[];
  readonly pinned?: boolean;
  // Only records whose retention hint carries this policy key (the column is not sealed).
  readonly retentionPolicyKey?: string;
  readonly includeExpired?: boolean;
  // Only rows whose validity ended at `nowMs` (wins over includeExpired). A separate bounded read
  // for expired rows keeps them out of a window of live rows (#4698 review).
  readonly expiredOnly?: boolean;
  readonly limit?: number;
  // Meaningful only relative to a `limit`-bounded page. KEIKO-0792 (#3328): supplying `offset`
  // without `limit` is rejected with a MemoryStorageValidationError from the public
  // listMemoriesAcrossScopes/listMemoriesByScope/listMemoryMetadataByScope entry points, rather
  // than silently discarding the offset and returning the full unpaged result.
  readonly offset?: number;
  readonly orderBy?: "createdAt" | "updatedAt" | "validFrom";
  readonly orderDir?: "asc" | "desc";
  // For includeExpired === false the vault uses the deterministic `now()` from the factory; this
  // override only exists so a caller can pin "expired relative to T" without mutating the clock.
  readonly nowMs?: number;
}

export interface MemoryCenterPageOptions extends Pick<
  ListMemoriesOptions,
  "type" | "status" | "sensitivity"
> {
  readonly scopeKinds?: readonly MemoryScopeKind[];
  readonly scopes?: readonly MemoryScope[];
  readonly includeRecord?: (record: MemoryMetadata) => boolean;
  readonly limit: number;
  readonly offset: number;
}

export interface MemoryCenterPage {
  readonly memories: readonly MemoryRecord[];
  readonly total: number;
}

export interface DeleteMemoryOptions {
  readonly tombstone: boolean;
  readonly forgetterSurface: string;
  readonly reviewerId?: MemoryReviewerId;
  readonly reason?: string;
  readonly nowMs: number;
}

// A statement the person asked to forget before anything was stored from it. Its hash and optional
// embedding suppress a later capture exactly like the tombstone of a deleted memory; the text itself
// is never written.
export interface MemoryForgottenStatement {
  readonly scope: MemoryScope;
  readonly body: string;
  readonly forgetterSurface: string;
  readonly reviewerId?: MemoryReviewerId;
  readonly reason?: string;
  readonly nowMs: number;
  readonly bodyEmbedding?: MemoryEmbeddingInput | Float32Array;
}

export interface MemoryVaultStore {
  readonly insertMemory: (record: MemoryRecord) => MemoryRecord;
  readonly updateMemory: (id: MemoryId, patch: MemoryUpdatePatch, nowMs: number) => MemoryRecord;
  readonly updateMemories: (updates: readonly MemoryBatchUpdate[]) => readonly MemoryRecord[];
  readonly applyGraphMutation: (mutation: MemoryGraphMutation) => MemoryGraphMutationResult;
  readonly getMemory: (id: MemoryId, scopes?: readonly MemoryScope[]) => MemoryRecord | undefined;
  /**
   * The accepted records among `ids` within `scopes`, read in one batch. Scopes are mandatory: an
   * empty list reads nothing. The result is in no particular order.
   */
  readonly getAcceptedMemoriesByIds: (
    ids: readonly MemoryId[],
    scopes: readonly MemoryScope[],
  ) => readonly MemoryRecord[];
  readonly deleteMemory: (id: MemoryId, options: DeleteMemoryOptions) => void;
  readonly deleteMemories: (
    deletes: readonly MemoryBatchDelete[],
    /** Revalidates a caller's selection under the same write lock as the delete. */
    assertSelection?: () => void,
  ) => readonly MemoryDeleteResult[];
  readonly listMemoryScopes: () => readonly MemoryScope[];
  // Local operator list without a content query. Sorting and page bodies share one snapshot.
  readonly listMemoryCenterPage: (options: MemoryCenterPageOptions) => MemoryCenterPage;
  readonly listMemoriesAcrossScopes: (
    scopes: readonly MemoryScope[],
    options?: ListMemoriesOptions,
  ) => readonly MemoryRecord[];
  readonly listMemoriesByScope: (
    scope: MemoryScope,
    options?: ListMemoriesOptions,
  ) => readonly MemoryRecord[];
  readonly listMemoryMetadataByScope: (
    scope: MemoryScope,
    options?: ListMemoriesOptions,
  ) => readonly MemoryMetadata[];
  // The memories of one scope whose body is this one, after the same normalisation a forget
  // tombstone is keyed on (case, punctuation and spacing do not count). Found by index, so the
  // answer does not depend on how many newer facts the scope holds. With `alsoEvidence`, a learned
  // fact whose evidence is these words is found too (v19).
  readonly listMemoryMetadataByBody: (
    scope: MemoryScope,
    body: string,
    options?: BodyLookupOptions,
  ) => readonly MemoryMetadata[];
  /** Eligible personal profile rows in pin, confirmation, recency and UTF-16 ID order. */
  readonly listStandingProfileCandidates: (
    userId: UserId,
    options: {
      readonly types: readonly MemoryType[];
      readonly minConfidenceExclusive: number;
      readonly nowMs: number;
      readonly limit: number;
    },
  ) => readonly { readonly id: MemoryId; readonly confirmations: number }[];
  readonly insertEdge: (edge: MemoryEdge) => MemoryEdge;
  readonly listOutgoingEdges: (memoryId: MemoryId) => readonly MemoryEdge[];
  readonly listIncomingEdges: (memoryId: MemoryId) => readonly MemoryEdge[];
  readonly listEdgesForMemories: (
    memoryIds: readonly MemoryId[],
  ) => ReadonlyMap<MemoryId, readonly MemoryEdge[]>;
  readonly deleteEdge: (edgeId: MemoryEdgeId) => void;
  readonly upsertEmbedding: (memoryId: MemoryId, embedding: MemoryEmbeddingInput) => void;
  readonly deleteEmbedding: (memoryId: MemoryId) => void;
  // A delayed body refresh may replace/invalidate only the body it actually embedded. The body
  // check and embedding mutation share a write transaction; false means no matching live record.
  readonly replaceEmbeddingForMemoryBody: (
    memoryId: MemoryId,
    expectedBody: string,
    embedding: MemoryEmbeddingInput | null,
  ) => boolean;
  // KEIKO-0440 (PR-review follow-up): reserved for `keiko memory reembed --force`. Atomic
  // vault-wide replace: delete every existing embedding row and insert the supplied set in
  // ONE transaction. Any failure inside the swap rolls the whole transaction back so the
  // prior vector space is preserved. Needed because upsertEmbeddingRow rejects a new
  // (provider, modelId, dimensions, metric) tuple while any old-tuple row remains — the
  // delete phase must complete before the first insert. Not intended for any other caller.
  // A pair whose `input` is null is staged on purpose without a vector (#4205 L1: the
  // embedding egress rule withholds its text from the provider): it counts as staged for the
  // drift checks, and the swap leaves that memory without an embedding.
  //
  // PR-review follow-up (Codex thread 3769903807): the optional `expectedSnapshot` map lets
  // the caller detect concurrent UPDATES to already-staged rows (not just concurrent INSERTs
  // of new rows). When provided, each row in memory_embeddings must appear in the map with a
  // matching `createdAt`; a mismatch means another writer replaced that memory's vector
  // during our staging window, so the swap aborts before the delete.
  //
  // PR-review follow-up (Codex thread 3770211415): the optional `expectedMemoryVersions` map
  // additionally binds each staged pair to the memories.updated_at we saw at stage time.
  // Inside the swap the vault reads the current memories.updated_at for each pair and
  // aborts if it differs — a concurrent body edit that happened while we were awaiting the
  // embed provider would otherwise commit a vector against the OLD body onto the new memory.
  //
  // PR-review follow-up (Codex thread 3771128741): the optional `expectedAcceptedIds` set
  // catches a concurrent CREATE / status → accepted that lands between the CLI's target
  // enumeration and this swap. When provided, the vault reads the current accepted-id set
  // inside the transaction and aborts if any id is missing from expectedAcceptedIds —
  // otherwise the newly-accepted memory would remain unembedded despite --force reporting
  // success.
  readonly replaceAllEmbeddings: (
    pairs: readonly { readonly memoryId: MemoryId; readonly input: MemoryEmbeddingInput | null }[],
    expectedSnapshot?: ReadonlyMap<MemoryId, number>,
    expectedMemoryVersions?: ReadonlyMap<MemoryId, number>,
    expectedAcceptedIds?: ReadonlySet<MemoryId>,
  ) => void;
  // KEIKO-0440 (PR-review follow-up, Codex thread 3769557887): expose the set of memoryIds
  // that currently carry an embedding row. `keiko memory reembed --force` uses this to stage
  // a new vector for every memory the vault-wide replace would delete, so a memory that was
  // accepted-then-archived (embedding retained by design) is preserved rather than silently
  // dropped. The list is order-agnostic and driven by embedding presence, not status.
  readonly listEmbeddedMemoryIds: () => readonly MemoryId[];
  // PR-review follow-up (Codex thread 3771011289): enumerate all memoryIds of a given status
  // in ONE query. `keiko memory reembed --force` needs a stable accepted-id set independent
  // of offset-paged listMemoriesAcrossScopes, whose OFFSET semantics skip rows if another
  // writer deletes an earlier page while the pagination is running.
  readonly listMemoryIdsByStatus: (status: MemoryStatus) => readonly MemoryId[];
  // PR-review follow-up (Codex thread 3771333886): return up to `limit` accepted memoryIds
  // that do NOT currently carry an embedding, in one stable query. `keiko memory reembed`
  // (default path) uses this so a small --limit does not force the CLI to materialise the
  // full accepted set + full embedded set to compute the difference.
  readonly listAcceptedMemoryIdsMissingEmbedding: (limit: number) => readonly MemoryId[];
  // PR-review follow-up (Codex thread 3771684315): O(1) counters for the CLI's report
  // rows so `reembed --limit 1` no longer materialises O(total memories) worth of ids
  // just to compute skipped and remaining.
  // Optional scope and clock restrict the count to the same live rows a recall can read.
  readonly countMemoriesByStatus: (
    status: MemoryStatus,
    activeIn?: { readonly scope: MemoryScope; readonly nowMs: number },
  ) => number;
  readonly countAcceptedMemoriesMissingEmbedding: () => number;
  // PR-review follow-up (Codex thread 3769903807): snapshot the (memoryId, createdAt) pairs
  // of every embedding row at a moment in time. The force reembed pipeline captures this
  // BEFORE its network-backed staging phase and hands it back to replaceAllEmbeddings so a
  // concurrent update to an already-staged row is detected (createdAt mismatch), not just
  // a concurrent insert.
  readonly snapshotEmbeddedMemoryIds: () => ReadonlyMap<MemoryId, number>;
  readonly getEmbedding: (memoryId: MemoryId) => MemoryEmbeddingRow | undefined;
  readonly getEmbeddings: (
    memoryIds: readonly MemoryId[],
  ) => ReadonlyMap<MemoryId, MemoryEmbeddingRow>;
  readonly listTombstonesByScope: (scope: MemoryScope) => readonly MemoryTombstone[];
  readonly listTombstonesPage: (
    scopes: readonly MemoryScope[],
    limit: number,
    after?: MemoryTombstoneLedgerCursor,
  ) => MemoryTombstonePage;
  readonly recordForgottenStatements: (
    statements: readonly MemoryForgottenStatement[],
  ) => readonly MemoryTombstone[];
  // `personOnly` is the person's own statement: a tombstone an unattended pass (maintenance,
  // retention) left does not refuse it, whatever status its record had (#4223).
  readonly hasForgetTombstoneForBody: (
    scope: MemoryScope,
    body: string,
    options?: ForgetTombstoneRefusalOptions,
  ) => boolean;
  // Sealed embeddings of forgotten memories in this scope (GEN-AI-MEMORY-003, RB-4). Lets a capture
  // boundary suppress a semantic paraphrase of a forgotten fact — cosine-similar but a different
  // body_hash — without ever exposing the forgotten body text itself.
  readonly hasSemanticallySimilarForgetTombstone: (
    scope: MemoryScope,
    candidate: MemoryEmbeddingInput | Float32Array,
    threshold: number,
    options?: ForgetTombstoneRefusalOptions,
  ) => boolean;
  readonly purgeTombstonesByScopeBefore: (scope: MemoryScope, forgottenBeforeMs: number) => number;
  // Access tracking (#204). `recordAccess` upserts an insert-or-increment counter for each id
  // (a recall reflex from the retrieval surface); `getAccessStats` reads the counters back for the
  // maintenance planner. Both operate on the cleartext `memory_access` table — no content.
  readonly recordAccess: (ids: readonly MemoryId[], nowMs: number, conversationId?: string) => void;
  /** Consecutive failed learning passes for a committed user message, across restarts. */
  readonly learningFailureCount: (sourceMessageId: string) => number;
  readonly recordLearningFailure: (sourceMessageId: string) => number;
  readonly clearLearningFailures: (sourceMessageId: string) => void;
  /** Reinforces a fact once for an ordered learning turn. Returns true when counted. */
  readonly recordLearnedConfirmation: (
    id: MemoryId,
    conversationId: string,
    position: MemoryConfirmationPosition,
    nowMs: number,
  ) => boolean;
  // An answer drew on these memories. Remembered for "Vergiss das"; it does not strengthen them.
  readonly recordUse: (ids: readonly MemoryId[], nowMs: number, conversationId: string) => void;
  // Outcome tracking (#204, O-V1). `recordOutcome` appends a governed retention judgement (utility
  // in [0,1]) for each id — a proposal accepted (1) / rejected (0), a conflict won (1) / lost (0),
  // an accepted correction superseding its origin (0). It never advances the access counter or
  // timestamp; the maintenance planner folds the mean utility into effective strength so a
  // proven-useful memory resists disuse-forgetting and a proven-bad one fades sooner.
  readonly recordOutcome: (ids: readonly MemoryId[], utility: number, nowMs: number) => void;
  readonly getAccessStats: (ids?: readonly MemoryId[]) => ReadonlyMap<MemoryId, MemoryAccessStat>;
  // What one chat itself last confirmed and drew on. Another chat's touches are not in it (#4212).
  readonly getConversationTouches: (
    conversationId: string,
  ) => ReadonlyMap<MemoryId, MemoryConversationTouch>;
  readonly close: () => void;
}

export interface MemoryVaultFactoryOptions {
  readonly memoryDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => number;
  readonly newTombstoneId?: () => string;
  readonly redactString?: (input: string) => string;
  readonly onMemoryEvent?: (event: MemoryEvent) => void;
  // Called inside the delete transaction after all SQL changes have been applied and before
  // COMMIT. This is intentionally delete-only: privacy-critical forget/delete audit can throw here
  // to roll back the memory mutation, while the public onMemoryEvent contract remains post-commit.
  readonly onDeleteEventsBeforeCommit?: (events: readonly MemoryEvent[]) => void;
  // Test-only injection seams for encryption-at-rest (ADR-0035). Production callers pass neither:
  // createMemoryVault resolves the key internally via resolveVaultKey. `cipher` overrides the whole
  // cipher; `vaultKey` supplies a deterministic 32-byte key without touching the keychain/keyfile.
  readonly cipher?: MemoryContentCipher;
  readonly vaultKey?: Buffer;
}
