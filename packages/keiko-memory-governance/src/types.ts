// Public type surface for @oscharko-dev/keiko-memory-governance (Epic #204 child #209).
// Pure types only — no IO, no clock, no randomness. Every function exported from this
// package consumes a `GovernanceContext` instead of reading the wall clock or generating
// a reviewer id internally; the caller (BFF route handler, MemoriaViva UI, workflow
// orchestrator) is the authoritative source of both.

import type {
  ConversationId,
  MemoryForgetReason,
  MemoryId,
  MemoryReviewerId,
  MemoryScope,
  MemoryType,
} from "@oscharko-dev/keiko-contracts/memory";

// ─── Governance context ───────────────────────────────────────────────────────
// Passed into every public builder. `reviewerId` is the durable identity recorded on the
// resulting envelope; `nowMs` is the epoch ms timestamp the envelope carries. Optional
// `reason` and `reviewerNote` are surfaced verbatim onto the envelope when the validator
// allows them — bounded by the contracts-side string length budgets.
export interface GovernanceContext {
  readonly reviewerId: MemoryReviewerId;
  readonly nowMs: number;
}

// ─── Forget selectors ─────────────────────────────────────────────────────────
// The forget API is a SELECTION pure function (`selectMemoriesForForget`) followed by a
// MAPPING pure function (`buildForgetOperations`). The discriminated union below pins
// the supported selection axes; an unknown `kind` is a compile error and a runtime
// `GovernanceError("unsupported-selector")`.
//
// `by-time-window` is inclusive of the boundary: a record whose `createdAt` is exactly
// `nowMs - olderThanMs` is selected. `olderThanMs` MUST be a finite non-negative number;
// the selector function throws otherwise.
export type ForgetSelector =
  | { readonly kind: "by-id"; readonly memoryId: MemoryId }
  | { readonly kind: "by-scope"; readonly scope: MemoryScope }
  | { readonly kind: "by-type"; readonly scope: MemoryScope; readonly type: MemoryType }
  | {
      readonly kind: "by-source-conversation";
      readonly scope: MemoryScope;
      readonly sourceConversationId: ConversationId;
    }
  | { readonly kind: "by-time-window"; readonly scope: MemoryScope; readonly olderThanMs: number };

export type ForgetSelectorKind = ForgetSelector["kind"];

// ─── Forget option flags ──────────────────────────────────────────────────────
// `protectPinned` defaults to TRUE at the call site of `selectMemoriesForForget` — pinned
// memories are excluded unless the caller explicitly opts in. `protectArchived` defaults
// to FALSE: an archived record is already not in active retrieval, so a re-selection by
// a retention sweep is acceptable.
export interface SelectMemoriesForForgetOptions {
  readonly nowMs: number;
  readonly protectPinned?: boolean;
  readonly protectArchived?: boolean;
}

export interface BuildForgetOperationsOptions {
  readonly writeTombstone: boolean;
  readonly reason?: MemoryForgetReason;
  // Archived retention candidates require an explicit, caller-bound acknowledgement.
  // The reason code alone is not proof because any caller can construct it.
  readonly acknowledgedArchivedMemoryIds?: readonly MemoryId[];
}

// ─── Re-export the selector kind list at runtime ──────────────────────────────
// Frozen at the value level so a downstream switch can iterate it without re-deriving the
// literal set.
export const FORGET_SELECTOR_KINDS: readonly ForgetSelectorKind[] = [
  "by-id",
  "by-scope",
  "by-type",
  "by-source-conversation",
  "by-time-window",
] as const;
