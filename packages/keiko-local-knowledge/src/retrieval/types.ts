// Type contracts for the retrieval layer (Epic #189, Issue #199). Retrieval is the
// runtime side of the Local Knowledge Connector pipeline that #196 fed: a query string +
// a `ComposedRetrievalScope` (#263) → a ranked list of `RetrievalReference` taken from the
// `vectors` table, plus a `GroundedContextPack` derived from those references (citations
// only, never raw text body unless the capsule's `outputMode === "raw"` — and even then
// the body is sourced from the parsed-units row, not embedded vectors).
//
// `RetrievalResult` carries an explicit `noEvidence` boolean rather than overloading an
// empty `references` array because the caller (#200 Conversation Center integration) needs
// to discriminate "we scanned and found nothing" from "the answer-grounding policy refused
// to release the references". A short, closed-enumeration `reason` string lets the UI map
// the result to a precise message without re-deriving state.
//
// `RetrievalError` extends KnowledgeStoreError so callers that catch the parent class
// still see the failure — same pattern as `IndexingError` in `../indexing/types.ts`.

import type {
  CapsuleSetId,
  KnowledgeCapsuleId,
  RetrievalReference,
} from "@oscharko-dev/keiko-contracts";

import { KnowledgeStoreError } from "../errors.js";

// ─── Errors ──────────────────────────────────────────────────────────────────
export type RetrievalErrorCode =
  | "EMBEDDING_ADAPTER_FAILED"
  | "INCOMPATIBLE_EMBEDDING_IDENTITY"
  | "CAPSULE_NOT_FOUND"
  | "INVALID_QUERY"
  | "STORE_READ_FAILED";

export class RetrievalError extends KnowledgeStoreError {
  public override readonly name: string = "RetrievalError";
  public readonly code: RetrievalErrorCode;
  public constructor(code: RetrievalErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.code = code;
  }
}

// ─── Query / result shapes ───────────────────────────────────────────────────
// Exactly one of `capsuleSetId` or `capsuleId` is honoured. When neither is supplied the
// runner returns `noEvidence: true` with `reason: "no-scope"` — we never search globally.
export interface RetrievalQuery {
  readonly capsuleSetId?: CapsuleSetId;
  readonly capsuleId?: KnowledgeCapsuleId;
  readonly text: string;
  readonly topK?: number;
  readonly minScore?: number;
  readonly strategy?: RetrievalStrategy;
}

export type RetrievalStrategy = "auto" | "balanced" | "exact" | "broad";
export type ResolvedRetrievalStrategy = Exclude<RetrievalStrategy, "auto">;

export interface QueryTransformRequest {
  readonly query: string;
  readonly strategy: "broad";
  readonly maxVariants: number;
  readonly signal?: AbortSignal;
}

export interface QueryTransformer {
  readonly rewrite: (request: QueryTransformRequest) => Promise<readonly string[]>;
}

// Closed enumeration of `noEvidence` reasons. The strings line up with the BLOCKER
// taxonomy from the Epic #189 contracts so a UI/audit consumer can branch on `reason`
// without parsing free-form messages. `incompatible-embedding-identity` matches the
// indexing-layer code so a capsule re-bound to a new embedding model produces the same
// surface in both pipelines.
export type RetrievalNoEvidenceReason =
  | "no-scope"
  | "no-vectors"
  | "incompatible-embedding-identity"
  | "dense-scan-too-large"
  | "below-min-score"
  | "answer-grounding-rejected"
  | "no-evidence-stated"
  | "empty-query"
  | "embedding-failed"
  | "policy-denied";

/** Why the search itself, past scope and question checks, returned no passage. */
export type SearchEmptyReason = Extract<
  RetrievalNoEvidenceReason,
  | "no-vectors"
  | "incompatible-embedding-identity"
  | "dense-scan-too-large"
  | "below-min-score"
  | "embedding-failed"
  | "policy-denied"
>;

export interface RetrievalResult {
  readonly references: readonly RetrievalReference[];
  readonly noEvidence: boolean;
  readonly reason?: RetrievalNoEvidenceReason;
  // True when a dense embedding lane degraded but lexical candidates kept the
  // result non-empty. Observability signal for callers; does not change which
  // references are returned or whether noEvidence fires.
  readonly embeddingDegraded?: true;
  readonly diagnostics?: RetrievalDiagnostics;
}

export type RetrievalEmbeddingLaneStatus =
  | "searched"
  | "degraded"
  | "embedding-failed"
  | "identity-incompatible"
  | "no-vectors"
  | "policy-denied";

export interface RetrievalEmbeddingLaneDiagnostics {
  readonly laneId: string;
  readonly capsuleIds: readonly KnowledgeCapsuleId[];
  readonly status: RetrievalEmbeddingLaneStatus;
  readonly queryEmbeddingRequested: boolean;
  readonly vectorCount: number;
  readonly denseCandidateCount: number;
  // A degraded lane can still have completed a dense scan even when no candidate matched.
  readonly denseSearchRan?: true;
  // Pods of this lane with keyword rows but no vectors in the searched scope: only keywords reached
  // them, whatever `status` says about the pods beside them. Absent when there are none.
  readonly keywordOnlyCapsuleIds?: readonly KnowledgeCapsuleId[];
}

export interface RetrievalDiagnostics {
  readonly mode: "hybrid" | "dense-only" | "lexical-only" | "lexical-degraded";
  readonly strategy: ResolvedRetrievalStrategy;
  readonly denseCandidateCount: number;
  readonly lexicalCandidateCount: number;
  readonly fusedCandidateCount: number;
  readonly denseCandidateBudget: number;
  readonly lexicalCandidateBudget: number;
  readonly fusedCandidateBudget: number;
  readonly queryVariantCount: number;
  // True when at least one query variant's lexical lane recovered candidates via the OR recall
  // fallback (see `LEXICAL_OR_FALLBACK_RRF_WEIGHT`) rather than a strict AND/exact match. A
  // count/mode-only signal — never which variant or which terms triggered it.
  readonly lexicalOrFallbackUsed: boolean;
  // How many keyword candidates contain only part of the question's term groups, so fusion weighs
  // them by that share unless they hold a rare exact term (#4798). A count only — never which terms matched.
  readonly lexicalPartialCoverageCount: number;
  // How many dense-lane leaders fusion lifted back to their floor position (#4882). A count only.
  readonly denseLeaderLiftCount: number;
  readonly denseIndex: "available" | "guided" | "ann" | "missing" | "skipped-too-large";
  readonly lexicalIndex: "available" | "missing" | "query-error";
  readonly vectorIndex: RetrievalVectorIndexDiagnostics;
  readonly embeddingLaneCount?: number;
  readonly embeddingLanes?: readonly RetrievalEmbeddingLaneDiagnostics[];
  // A central-model mismatch refuses the entire pod, unlike a dense-lane failure with lexical fallback.
  readonly refusedCentralEmbeddingCapsuleIds?: readonly KnowledgeCapsuleId[];
}

export interface RetrievalVectorIndexDiagnostics {
  readonly provider: "brute-force" | "usearch";
  readonly status:
    | "disabled"
    | "available"
    | "fallback-unavailable"
    | "fallback-encrypted-store"
    | "fallback-unsupported-metric"
    | "fallback-incompatible-identity"
    // The capsule's vectors exceed the bound on what may be held in the in-memory ANN index
    // (ADR-0153 D3). Brute force answers instead; the diagnostic carries counts, never content.
    | "fallback-index-too-large"
    | "fallback-query-error";
  readonly reason?: string;
  // Opaque identifier for an unexpected internal failure. The server uses the same value for its
  // body-free operator diagnostic; no error message, query, path, or content crosses this surface.
  readonly correlationId?: string;
  readonly indexName?: string;
  readonly vectorCount?: number;
  readonly searchMode?: "exact" | "ann";
  readonly examinedCandidateCount?: number;
  readonly estimatedIndexBytes?: number;
}

// ─── Defaults ────────────────────────────────────────────────────────────────
// Match the scope's contract maxima for #200 the conversation-center surface: 10 is a
// reasonable default that still fits in a small context budget for an LLM grounding
// prompt and matches the "Top-K = 10" convention from sibling vector-store products.
export const DEFAULT_RETRIEVAL_TOP_K = 10;
// Hard cap on `topK`. A caller asking for more than this is clamped silently — we never
// surface every vector in a large capsule because that breaks the "ranked top-K" contract
// the answer-grounding policy depends on.
export const MAX_RETRIEVAL_TOP_K = 100;

// Re-export so consumers can import the contract types from this barrel.
export type { RetrievalReference };
export type { CitationReference } from "@oscharko-dev/keiko-contracts";
