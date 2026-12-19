// Public surface of @oscharko-dev/keiko-memory-capture (Epic #204 child #207).
// Keeping this file the SOLE entry point prevents downstream packages from reaching into
// private modules (ADR-0019 trust rule 7). The capture layer is the PRIMARY secret-rejection
// boundary: storage (#206) and audit (#214) treat the body as already-policy-gated.

export { SALIENCE_ITEM_KEYS, SALIENCE_LEVELS, SALIENCE_SUBJECTS } from "./salience-result.js";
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
  callSalienceWindow,
  extractSalientMemories,
  learnFromSalienceTurnAnswer,
  SALIENCE_FACT_TYPES,
  salienceTurnAnswer,
  splitSalienceWindowAnswer,
  statesWords,
  type LearnedItem,
  type SalienceLearnDeps,
  type SalienceTurnAnswer,
  type SalienceTurnLearning,
  type SalienceWindowAnswer,
} from "./salience.js";
export {
  MAX_WINDOW_TEXT_CHARS,
  MAX_WINDOW_TURNS,
  planSalienceWindow,
  windowTextChars,
  type SalienceWindowPlan,
  type SalienceWindowTurn,
} from "./salience-window.js";
export {
  DECISION_STATUSES,
  REASON_MOODS,
  REASON_POLARITIES,
  REASON_SPEAKERS,
} from "./decision-structure.js";
export { sameFactWord } from "./words.js";
export { FACT_DROP_REASONS } from "./fact-admission.js";
export {
  FACT_CHANGE_BASES,
  FACT_RELATION_LABELS,
  statesSameFact,
  type FactChangeBasis,
  type FactRelationLabel,
  type KnownFact,
} from "./fact-relation.js";
export { memoryTextEgressRejectionReason } from "./capture-safety.js";
export {
  memoryTextCaptureRejectionReason,
  memoryTextSecretEgressRejectionReason,
} from "./capture-safety.js";
// Individual extractors are NOT re-exported: callers must go through the top-level capture
// surface so the pre-flight (empty / length / restricted-default) and priority order are
// enforced uniformly. The internal modules (intent-explicit, policy,
// secret-patterns, scope-inference, _envelopes, _constants) stay package-private per
// ADR-0019 trust rule 7.
