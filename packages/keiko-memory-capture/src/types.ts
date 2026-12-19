// Public types for keiko-memory-capture (Epic #204 child #207).
//
// Capture is purely deterministic: the caller injects clock (`nowMs`) and id factories (`newId`,
// `newProposalId`) via `CaptureContext`, so the same input + context produces a byte-identical
// outcome. This keeps the evaluation harness (#215) and audit ledger (#214) reproducible.

import type {
  ConversationId,
  MemoryForget,
  MemoryId,
  MemoryProposal,
  MemoryProvenance,
  MemoryProposalId,
  MemoryScope,
  MemoryScopeKind,
  MemorySensitivity,
  MemoryStructuredPayload,
  MemorySupersession,
  MemoryUpdate,
  ProjectId,
  UserId,
  WorkflowDefinitionId,
  WorkflowRunId,
  WorkspaceId,
} from "@oscharko-dev/keiko-contracts/memory";

import type { RejectionReason } from "./errors.js";
import type { DecisionDropReason } from "./decision-structure.js";
import type { FactDropReason } from "./fact-admission.js";
import type { FactChangeBasis, FactRelationLabel, KnownFact } from "./fact-relation.js";

// Capture context — the caller's slice of identity and clock for one capture call.
//
// Optional coordinates are explicit: a capture made inside a project chat carries `projectId`;
// a capture from a workflow run carries `workflowDefinitionId` and `sourceWorkflowRunId`. Scope
// inference reads these to decide where the candidate memory should live.
export interface CaptureContext {
  readonly userId: UserId;
  readonly workspaceId?: WorkspaceId;
  readonly projectId?: ProjectId;
  readonly workflowDefinitionId?: WorkflowDefinitionId;
  readonly sourceWorkflowRunId?: WorkflowRunId;
  readonly conversationId?: ConversationId;
  readonly sourceSurface?: MemoryProvenance["sourceSurface"];
  // Epoch milliseconds. Caller-supplied so the layer stays pure; the audit ledger pins this as
  // the capture timestamp on the resulting envelope's provenance.
  readonly nowMs: number;
  // Per-call ID factories. Caller decides whether ids are uuids, ulids, or monotonic counters.
  readonly newMemoryId: () => MemoryId;
  readonly newProposalId: () => MemoryProposalId;
}

// Caller-side resolver used by the forget/update intent extractors to detect ambiguity.
// Returns the list of memory ids that match a free-form target phrase (e.g. "the test runner
// preference"). Returning 0 matches => no candidate to operate on; 1 match => proceed; >1 matches
// => the extractor emits a `rejected` outcome with `ambiguous-{forget,update}`.
//
// Kept callback-shaped (not async, not Promise) so capture stays a pure-function layer; the BFF
// route that owns the resolver may resolve the lookup synchronously from a pre-loaded scope view.
export type CaptureMemoryResolver = (target: string, scope: MemoryScope) => readonly MemoryId[];

// A deployment-defined, named content class that must never become a memory. Category names and
// matched substrings stay inside the policy boundary; callers receive only `denied-category`.
// Matchers follow the same ReDoS-safety responsibility as customerIdentifierMatchers below.
interface DeniedCategoryMatcher {
  readonly category: string;
  readonly matchers: readonly RegExp[];
}

// Caller policy knobs. All optional with conservative defaults; the type pins the shape.
export interface CapturePolicyOptions {
  // Mode-independent hard denials layered after the fixed secret scanner and before sensitivity.
  // Each entry is named for deployment governance, but neither the name nor matched content is
  // emitted from the rejection path.
  readonly deniedCategoryMatchers?: readonly DeniedCategoryMatcher[];
  // Additional rejection patterns the deployment knows about (e.g. customer names that must never
  // be memorised). Each matcher is a RegExp — the caller is responsible for ReDoS safety per the
  // security package conventions. Matched candidates reject with `customer-identifier`.
  readonly customerIdentifierMatchers?: readonly RegExp[];
  // Sensitivity assigned when the body shows no PII/confidentiality markers. Defaults to "public".
  // Set to "confidential" to force every candidate to require explicit approval.
  readonly defaultSensitivity?: MemorySensitivity;
  // Forget/update target resolver. The capture layer needs a concrete MemoryId before it can emit
  // a governed MemoryForget or MemoryUpdate operation, so callers that want those intents to work
  // must provide a scope-limited resolver.
  readonly resolver?: CaptureMemoryResolver;
  // Resolves a forget target when the caller can see further than one scope: a person forgetting
  // a fact does not know which scope the learner chose for it. Falls back to `resolver`.
  readonly forgetResolver?: CaptureMemoryResolver;
  // Whether `{ kind: "global" }` scope is allowed. Defaults to false (fail-closed) so a stray
  // scope hint cannot silently elevate a candidate to a cross-user fact.
  readonly allowGlobalScope?: boolean;
  // Optional override for the scope kind. When unset, scope-inference picks the most specific
  // coordinate available on the context (project > workspace > workflow > user).
  readonly scopeKind?: MemoryScopeKind;
  // Where a person's "Merke dir" lands when neither the statement nor scopeKind names a scope.
  readonly rememberScopeKind?: MemoryScopeKind;
  // Hard cap on body length BEFORE secret scanning. Captures longer than this reject with
  // `exceeds-length-limit`. The default mirrors the contract validator's body cap.
  readonly maxBodyChars?: number;
}

// Discriminated outcome union. Every kind carries the minimum payload the next layer needs.
// `kind:"candidate"` always carries `requiresApproval` so the BFF route can immediately decide
// whether to display a confirmation prompt without re-reading the proposal's sensitivity.
export type CaptureStatementKind = "forget" | "update" | "correction" | "remember";

export type CaptureOutcome =
  | {
      readonly kind: "candidate";
      readonly proposal: MemoryProposal;
      readonly requiresApproval: boolean;
    }
  | { readonly kind: "update"; readonly operation: MemoryUpdate }
  | {
      readonly kind: "forget";
      readonly operation: MemoryForget;
      readonly requiresConfirmation: boolean;
    }
  | { readonly kind: "supersession"; readonly operation: MemorySupersession }
  | {
      readonly kind: "rejected";
      readonly reason: RejectionReason;
      // Which statement was refused. Absent when the text was no statement at all, such as an
      // ordinary message over the length limit.
      readonly statement?: CaptureStatementKind;
    };

// ─── Salience capture (model-assisted) ───────────────────────────────────────
// Input for `extractSalientMemories`. `knownFacts` are the facts already stored for the
// conversation's scopes; `assistantText` is CONTEXT ONLY — the extractor never stores the assistant's
// own claims as user facts. `sourceMessageIds` name the person's turns the facts come from.
export interface SalienceInput {
  readonly userText: string;
  // A deferred turn interprets calendar expressions on the day the person spoke.
  readonly sourceTimestampMs?: number;
  // The person's previous message in this conversation: context for a pronoun, never a source.
  readonly previousUserText?: string;
  readonly assistantText?: string;
  readonly knownFacts: readonly KnownFact[];
  readonly sourceMessageIds?: readonly string[];
  readonly context: CaptureContext;
  readonly policy?: CapturePolicyOptions;
}

export type SalienceDropReason =
  | FactDropReason
  | DecisionDropReason
  | "unknown-type"
  | "denied-content"
  | "missing-kind"
  | "unknown-kind"
  | "unknown-relevance"
  | "missing-relevance"
  | "unknown-relation"
  | "unknown-subject"
  | "invalid-target"
  | "malformed-item"
  | "low-relevance"
  | "truncated"
  | "invalid-turn"
  | "malformed-answer";

export interface SalienceCounts {
  readonly attemptedCount: number;
  readonly malformedCount: number;
  readonly truncatedCount: number;
  readonly highCount: number;
  readonly mediumCount: number;
  readonly lowCount: number;
  readonly lastingCount: number;
  readonly eventCount: number;
  readonly planCount: number;
  readonly stateCount: number;
}

// How a learned candidate stands to what is already stored.
export type LearnedFactRelation =
  | { readonly kind: "new" }
  | { readonly kind: "supersede"; readonly memoryId: MemoryId; readonly basis: FactChangeBasis };

export type SalienceOutcome =
  | {
      readonly kind: "candidate";
      readonly proposal: MemoryProposal;
      readonly requiresApproval: boolean;
      readonly relation: LearnedFactRelation;
      readonly relationLabel: FactRelationLabel;
    }
  // The person said it again. Nothing new is stored; the existing memory records the confirmation.
  | {
      readonly kind: "confirmation";
      readonly memoryId: MemoryId;
      readonly relationLabel: FactRelationLabel;
    }
  // The person gave the reason for a decision Keiko learned before (#4697). The decision keeps its
  // record, words, pin, validity and source; its payload gains the reason, and the message the
  // reason came from joins its sources, in a revision-checked update of the record as the learner
  // saw it.
  | {
      readonly kind: "details-added";
      readonly memoryId: MemoryId;
      readonly payload: MemoryStructuredPayload;
      // The person's words that give the reason.
      readonly evidenceSpan: string;
      readonly sourceMessageIds?: readonly string[];
      readonly relationLabel: FactRelationLabel;
    };

export type SalienceDiagnostic =
  | { readonly kind: "parse-or-empty-output"; readonly rawItemCount: 0 }
  | {
      readonly kind: "dropped-model-items";
      readonly reason: SalienceDropReason;
      readonly count: number;
    }
  | {
      readonly kind: "zero-candidates-after-filter";
      readonly rawItemCount: number;
      readonly acceptedCount: 0;
    }
  | {
      readonly kind: "extraction-summary";
      readonly counts: SalienceCounts;
      readonly rawItemCount: number;
      readonly acceptedCount: number;
      readonly knownFactCount: number;
      /** Decisions learned and reasons added to learned decisions (#4697). */
      readonly decisionCount?: number;
      readonly reasonAddedCount?: number;
      /**
       * How many of the model's items carried each subject label, before any check: the label is
       * a hint the person's words decide on, so its use stays visible (#4698 lab finding).
       */
      readonly subjectLabels: SalienceSubjectLabelCounts;
    };

export interface SalienceSubjectLabelCounts {
  readonly self: number;
  readonly team: number;
  readonly other: number;
  readonly unclear: number;
}

export type SalienceModelMessageRole = "system" | "user" | "assistant";

export interface SalienceModelMessage {
  readonly role: SalienceModelMessageRole;
  readonly content: string;
}

// Dependencies for `extractSalientMemories`. `callModelMessages` is the production IO boundary and
// preserves role separation, so assistant text remains context instead of being blended into the
// extraction subject. `callModel(system, user)` is retained as a compatibility fallback for older
// pure callers. The clock/id factories are deps-authoritative: they overlay the caller's
// CaptureContext so the resulting envelopes are deterministic under test (decision 3).
export interface SalienceDeps {
  readonly callModel: (system: string, user: string) => Promise<string>;
  readonly callModelMessages?: (messages: readonly SalienceModelMessage[]) => Promise<string>;
  readonly now: () => number;
  readonly newMemoryId: () => MemoryId;
  readonly newProposalId: () => MemoryProposalId;
  readonly onDiagnostic?: (diagnostic: SalienceDiagnostic) => void;
}
