// Conversation Center wiring contracts (Epic #189, Issue #200). The conversation/ layer
// is the *integration seam* that exposes the #199 retrieval pipeline to the Conversation
// Center BFF. The BFF (in `packages/keiko-server`, out of scope here) calls
// `runGroundedAnswer` when a chat user submits a question with a CapsuleSet (or single
// Capsule) selected; the runner composes retrieval + grounded-context assembly + an
// injected `AnswerGenerator` and returns a structured answer with mapped citations.
//
// Three shapes live here:
//   * `ConversationGroundedQuery` — the BFF's input. Exactly one of `capsuleId` or
//     `capsuleSetId` may be set (the runner enforces this; "neither" surfaces as a
//     `no-scope` answer, the same contract the underlying retrieval runner uses).
//   * `ConversationGroundedAnswer` — the BFF's output. Carries the answer text, the
//     citations the answer is grounded in, the verbatim `LocalKnowledgeGroundedContextPack`
//     (so the audit ledger can persist the same shape #199 already documents), and the
//     `noEvidence` flag the UI uses to phrase its message.
//   * `AnswerGenerator` — the injectable port that turns a context pack into an answer
//     string. Production composition uses `ModelGatewayAnswerGenerator` to call `Gateway.chat`;
//     tests inject local fixtures at the runner boundary.
//
// `ConversationGroundedAnswer.references` is the SAME `RetrievalReference` array the pack
// was assembled from — the BFF and audit ledger need both the human-readable citation
// metadata (in `pack.citations`) and the score-bearing retrieval refs (here) without
// re-deriving one from the other.

import type { CitationReference, RetrievalReference } from "@oscharko-dev/keiko-contracts";
import type { GroundedRerankerDiagnostics } from "@oscharko-dev/keiko-contracts/bff-wire";
import type { OwnAssessmentPolicy } from "@oscharko-dev/keiko-contracts/runtime/grounded-assessment";

import type { LocalKnowledgeGroundedContextPack } from "../retrieval/context-pack-assembler.js";
import type {
  RetrievalDiagnostics,
  RetrievalNoEvidenceReason,
  RetrievalQuery,
} from "../retrieval/types.js";

// ─── Query / answer shapes ───────────────────────────────────────────────────

export interface ConversationGroundedQuery {
  // Opaque id; the runtime does not parse it. The BFF passes its chat-message id so the
  // audit ledger can correlate the persisted evidence row with the chat that produced it.
  readonly conversationId: string;
  readonly capsuleId?: RetrievalQuery["capsuleId"];
  readonly capsuleSetId?: RetrievalQuery["capsuleSetId"];
  readonly text: string;
  // Optional generation-only question assembled by the BFF. Retrieval and reranking remain bound
  // to `text`, preventing governed personal context from changing evidence selection.
  readonly answerQuestion?: string | undefined;
  // Explicit BFF admission: governed personal context is available for generation even when
  // source retrieval returns no references. It never participates in retrieval or reranking.
  readonly answerOnlyContextAvailable?: boolean | undefined;
  // Whether the answer may carry Keiko's own, labelled assessment beside the source-backed part
  // (keiko-contracts `grounded-assessment`, ADR-0144). Absent means disabled: sources only. When
  // allowed, a question with no retrieved evidence still reaches the model, which may then answer
  // with its assessment alone.
  readonly ownAssessment?: OwnAssessmentPolicy | undefined;
  readonly topK?: number;
  readonly minScore?: number;
  readonly strategy?: RetrievalQuery["strategy"];
}

// `noEvidence: true` normally means `answer` and `references` are empty and the model was not
// called. The sole exception is `answerOnlyContextUsed: true`: governed personal context produced
// the answer while source references remain empty, so the UI must still label it ungrounded.
// `noEvidence: false` ⇒ `answer` is non-empty AND `references` has at least one entry
// (matched by `attachCitationsToAnswer` against inline `[n]` markers).
export interface ConversationGroundedAnswer {
  readonly answer: string;
  readonly references: readonly RetrievalReference[];
  readonly citations: readonly ConversationCitationReference[];
  readonly pack: LocalKnowledgeGroundedContextPack;
  readonly noEvidence: boolean;
  readonly answerOnlyContextUsed?: true | undefined;
  readonly reason?: RetrievalNoEvidenceReason;
  readonly reranker?: GroundedRerankerDiagnostics | undefined;
  readonly retrievalDiagnostics?: RetrievalDiagnostics | undefined;
  readonly embeddingDegraded?: true | undefined;
  // How many attached citations had weak lexical overlap with their excerpt (see
  // `ConversationCitationReference.lexicalSupport`). Absent when zero; a count for diagnostics.
  readonly weakCitationCount?: number | undefined;
  // How many of `references` the answer prompt carried. A generator that fits its prompt to the
  // model's window may send fewer than were retrieved; absent means all of them were sent.
  readonly promptReferenceCount?: number | undefined;
  // Keiko's own assessment, split off the model's answer; `answer` holds only the source-backed
  // part, so citations, repair and refusal detection never read the assessment.
  readonly ownAssessment?: string | undefined;
  // The policy disabled the assessment, yet the model wrote an assessment block: it was dropped,
  // so no unbacked words reach the answer.
  readonly ownAssessmentNeutralized?: true | undefined;
  // What became of the citation repair; absent when the model was not asked.
  readonly citationRepair?: GroundedCitationRepair | undefined;
  // What became of the prompt-only follow-up search (#4799); absent when it was not offered.
  readonly followUpSearch?: FollowUpSearchSummary | undefined;
}

// How a prompt-only follow-up search ended: the model answered at once although it could search
// ("not-used"), answered after at least one search that found new passages, or asked for a search
// that found nothing new (or repeated an earlier one), failed, or carried unusable words
// ("search-rejected": empty, too short or too long) and was then asked to answer.
export type FollowUpSearchOutcome =
  | "not-used"
  | "answered-after-search"
  | "stopped-no-new-evidence"
  | "search-failed"
  | "search-rejected"
  | "unanswered";

export interface FollowUpSearchSummary {
  readonly searchCount: number;
  readonly addedReferenceCount: number;
  readonly outcome: FollowUpSearchOutcome;
}

// A `[n]` marker the answer text uses, paired with the citation it points at. `marker`
// is the literal substring (e.g. "[1]") so the UI can highlight it without re-scanning;
// `index` is the 1-based position the marker referred to (matches the order of the refs
// in `ConversationGroundedAnswer.references`). Out-of-bounds markers are dropped by
// `attachCitationsToAnswer` so this array is always well-formed. A grouped marker such as
// `[1, 7, 8]` contributes one entry per index, each carrying its own single-index `marker`.
export interface ConversationCitationReference {
  readonly marker: string;
  readonly index: number;
  readonly citation: CitationReference;
  readonly reference: RetrievalReference;
  // Soft signal, never a filter: the claim sentence around this marker shares little vocabulary
  // with the cited excerpt (token equality, no stemming). The citation stays attached and linked;
  // the flag only feeds body-free diagnostics. Absent means "no weak-overlap observation".
  readonly lexicalSupport?: "weak";
}

// ─── AnswerGenerator port ────────────────────────────────────────────────────

export interface AnswerGeneratorInput {
  readonly query: ConversationGroundedQuery;
  readonly pack: LocalKnowledgeGroundedContextPack;
  readonly references: readonly RetrievalReference[];
  readonly citationRepair?: boolean | undefined;
  // Set while the model may still ask for one more search instead of answering (#4799). A
  // generator that can, adds this text to its prompt; one that ignores it simply always answers.
  readonly followUpSearchInstruction?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

// Returns the raw answer text. Citation markers (`[1]`, `[2]`, …) are conventional but
// not enforced at the type level — `attachCitationsToAnswer` is tolerant of missing or
// out-of-bounds markers. Implementations MUST NOT mutate any input.
export interface AnswerGenerator {
  readonly generate: (input: AnswerGeneratorInput) => Promise<string>;
  /**
   * The references the last `generate` call actually put into the prompt, in their prompt order.
   * A generator that fits its prompt to the model's window may send fewer than it was given; a
   * marker beyond them names evidence the model never saw and must not attach. Absent means every
   * given reference was sent.
   */
  readonly promptReferences?: () => readonly RetrievalReference[];
  /**
   * The references the answer's markers resolve against: the prompt's references, then every
   * passage an in-turn follow-up search returned to the model under the next numbers. Absent means
   * the prompt's references only.
   */
  readonly citableReferences?: () => readonly RetrievalReference[];
  /**
   * Whether a citation-repair call can still be admitted. A generator with a bounded number of
   * model calls answers false once they are spent; the completed answer is then kept as it is
   * instead of failing the turn on an optional repair. Absent means the repair may run.
   */
  readonly repairAvailable?: () => boolean;
  /**
   * Whether this answer reports a change tool run on the person's behalf (a created Jira issue, a
   * comment, or a change Keiko did not send). Such an answer states what happened; it does not cite
   * documents, so a repair that
   * regenerates it to add citations is skipped (`skipped-tool-action`). Absent means false.
   */
  readonly reportsToolAction?: () => boolean;
  /**
   * Whether a citation repair's failure is only the refusal of the optional call. Whether it fits
   * can be estimated in advance, so the refusal itself must not fail the turn either: the completed
   * answer is kept. Absent means no failure is such a refusal.
   */
  readonly repairRefused?: (error: unknown) => boolean;
  /**
   * Whether the last `generate` call's answer ended on its own rather than at its output limit. A
   * citation repair cut at that limit never replaces the complete answer it was asked to cite.
   * Absent means complete.
   */
  readonly lastAnswerComplete?: () => boolean;
}

/**
 * What became of the citation repair a grounded answer without citations is offered. A repair
 * replaces the answer only when it ended on its own and attached at least one citation; otherwise
 * the complete first answer stands (`rejected-truncated`, `rejected-uncited`).
 */
export type GroundedCitationRepair =
  | "not-needed"
  | "applied"
  | "rejected-truncated"
  | "rejected-uncited"
  | "skipped-budget"
  | "skipped-tool-action";

// Optional pre-answer reranker port. The BFF owns provider configuration; this package only sees
// already-retrieved references and returns a reordered subset for prompt assembly and citation
// attachment. Implementations MUST NOT mutate inputs.
export interface ReferenceRerankerInput {
  readonly query: ConversationGroundedQuery;
  readonly references: readonly RetrievalReference[];
  readonly signal?: AbortSignal | undefined;
}

export interface ReferenceRerankerResult {
  readonly references: readonly RetrievalReference[];
  readonly diagnostics: GroundedRerankerDiagnostics;
}

export interface ReferenceReranker {
  readonly rerank: (input: ReferenceRerankerInput) => Promise<ReferenceRerankerResult>;
}
