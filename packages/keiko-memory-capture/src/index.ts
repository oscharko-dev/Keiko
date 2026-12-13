// Public surface of @oscharko-dev/keiko-memory-capture (Epic #204 child #207).
// Keeping this file the SOLE entry point prevents downstream packages from reaching into
// private modules (ADR-0019 trust rule 7). The capture layer is the PRIMARY secret-rejection
// boundary: storage (#206) and audit (#214) treat the body as already-policy-gated.

export { KEIKO_MEMORY_CAPTURE_VERSION } from "./version.js";
export { CaptureRejection, type RejectionReason } from "./errors.js";
export type {
  CaptureContext,
  CaptureMemoryResolver,
  CaptureOutcome,
  CaptureStatementKind,
  CapturePolicyOptions,
  LearnedFactRelation,
  SalienceDiagnostic,
  SalienceDeps,
  SalienceDropReason,
  SalienceInput,
  SalienceOutcome,
  SalienceModelMessage,
  SalienceModelMessageRole,
} from "./types.js";
export { extractCandidatesFromUserText } from "./capture.js";
export {
  explicitStatementKind,
  forgetsOnlyIfStored,
  isExplicitMemoryStatement,
  isForgettableStatement,
  isMemoryForgetReference,
  isRememberRequest,
} from "./intent-explicit.js";
export {
  extractSalientMemories,
  learnerReadsPreviousTurn,
  SALIENCE_FACT_TYPES,
} from "./salience.js";
export { isNegated, sameFactWord } from "./fact-text.js";
export { statesChoice } from "./decision-text.js";
export { FACT_DROP_REASONS, mayResolvePreviousTurn } from "./fact-admission.js";
export {
  FACT_CHANGE_BASES,
  FACT_RELATION_LABELS,
  factReplacedByStatement,
  statesChangedFact,
  statesSameFact,
  type FactChangeBasis,
  type FactRelationLabel,
  type KnownDecisionDetail,
  type KnownFact,
} from "./fact-relation.js";
export { memoryTextEgressRejectionReason } from "./capture-safety.js";
export { classifySensitivity } from "./policy.js";
export {
  memoryTextCaptureRejectionReason,
  memoryTextSecretEgressRejectionReason,
} from "./capture-safety.js";
// Individual extractors are NOT re-exported: callers must go through the top-level capture
// surface so the pre-flight (empty / length / restricted-default) and priority order are
// enforced uniformly. The internal modules (intent-explicit, policy,
// secret-patterns, scope-inference, _envelopes, _constants) stay package-private per
// ADR-0019 trust rule 7.
