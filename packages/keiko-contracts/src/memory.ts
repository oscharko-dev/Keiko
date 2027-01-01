// Single-import target for the Governed Enterprise Memory Vault contract surface
// (Epic #204, Issue #205). Downstream packages import from
// `@oscharko-dev/keiko-contracts/memory` and reach every memory type, every const tuple,
// and every pure validator from here.
//
// Re-exports use the explicit `export type` form for type-only names and `export` for
// value-emitting symbols because verbatimModuleSyntax is on in tsconfig.base.json.

// ─── Core enums, branded IDs, schema version, status matrix ──────────────────
export type {
  ConversationId,
  EvidenceManifestId,
  MemoryAuditActionKind,
  MemoryAuditRecordId,
  MemoryEdgeId,
  MemoryEdgeKind,
  MemoryId,
  MemoryProposalId,
  MemoryReviewerId,
  MemoryScope,
  MemoryScopeKind,
  MemorySensitivity,
  MemorySourceKind,
  MemoryStatus,
  MemoryType,
  ProjectId,
  UserId,
  WorkflowDefinitionId,
  WorkflowRunId,
  WorkspaceId,
} from "./memory-contracts.js";
export {
  MEMORY_AUDIT_ACTION_KINDS,
  MEMORY_EDGE_KINDS,
  MEMORY_SCHEMA_VERSION,
  MEMORY_SCOPE_KINDS,
  MEMORY_SENSITIVITIES,
  MEMORY_SOURCE_KINDS,
  MEMORY_STATUSES,
  MEMORY_STATUS_TRANSITIONS,
  MEMORY_TYPES,
  MEMORY_TYPE_DECAY_HALF_LIFE_MULTIPLIERS,
  decayHalfLifeMultiplierForType,
} from "./memory-contracts.js";

// ─── Record types ─────────────────────────────────────────────────────────────
export type {
  MemoryEdge,
  MemoryModelIdentity,
  MemoryProvenance,
  MemoryRecord,
  MemoryRetentionHint,
  MemoryStructuredPayload,
  MemoryStructuredPayloadKind,
  MemorySuppressionReason,
  MemorySuppressionResult,
  MemoryUpdatePreImage,
  MemoryValidityInterval,
} from "./memory-records.js";
export {
  MEMORY_LEARNING_SURFACES,
  MEMORY_STRUCTURED_PAYLOAD_KINDS,
  PROFILE_EXCLUDED_MEMORY_TAG,
  CORRECTED_MEMORY_REASON,
  UNCONFIRMED_MEMORY_UPDATE_REASON,
  isCorrectedMemoryValue,
  isUnconfirmedMemoryUpdate,
  STANDING_FACT_RETENTION_POLICY_KEY,
  evaluateMemorySuppression,
  isMemoryStatusRecallable,
  memoryWordsText,
  personMemoryTags,
} from "./memory-records.js";

// ─── Operation envelopes ──────────────────────────────────────────────────────
export type {
  MemoryAuditAction,
  MemoryAuditInitiatorSurface,
  MemoryAuditRecord,
  MemoryForget,
  MemoryForgetReason,
  MemoryPin,
  MemoryProposal,
  MemoryRetrievalRequest,
  MemorySupersession,
  MemoryUnpin,
  MemoryUpdate,
  MemoryUpdateField,
} from "./memory-operations.js";
export {
  MEMORY_FORGET_REASON_ARCHIVED_RETENTION,
  MEMORY_AUDIT_INITIATOR_SURFACES,
  MEMORY_FORGET_REASON_EVICT_OVERFLOW,
  MEMORY_FORGET_REASON_EXPIRE_AGE,
  MEMORY_FORGET_REASON_EXPIRE_PROPOSAL,
  MEMORY_FORGET_REASON_EXPLICIT_USER_REQUEST,
  MEMORY_FORGET_REASON_PROPOSED_FAINT_AGED_OUT,
  MEMORY_FORGET_REASON_USER_REQUEST,
  MEMORY_FORGET_REASON_VALIDITY_EXPIRED,
  MEMORY_FORGET_REASONS,
  MEMORY_UPDATE_FIELDS,
} from "./memory-operations.js";

// ─── Validators ───────────────────────────────────────────────────────────────
export type {
  MemoryValidation,
  MemoryValidationFail,
  MemoryValidationOk,
  StaleModelMetadataInput,
  StatusTransitionCheck,
} from "./memory-validation.js";
export {
  checkStatusTransition,
  hasPaymentCardPanShape,
  hasStaleModelMetadata,
  looksLikeCredentialShape,
  looksLikeSecretShape,
  validateMemoryEdge,
  validateMemoryProvenance,
  validateMemoryScope,
  validateMemoryStructuredPayload,
  validateMemoryValidityInterval,
} from "./memory-validation.js";

// ─── Operation validators ─────────────────────────────────────────────────────
export {
  validateMemoryForget,
  validateMemoryPin,
  validateMemoryProposal,
  validateMemorySupersession,
  validateMemoryUnpin,
  validateMemoryUpdate,
} from "./memory-operations-validation.js";

// ─── Retrieval validator + scope reachability ────────────────────────────────
export {
  isScopeReachable,
  scopeCoordinateKey,
  validateMemoryRetrievalRequest,
} from "./memory-retrieval-validation.js";

// ─── Audit record validator ──────────────────────────────────────────────────
export { validateMemoryAuditRecord } from "./memory-audit-validation.js";

// ─── Audit event surface (#214) ──────────────────────────────────────────────
export type { MemoryAuditEvent, MemoryAuditEventKind } from "./memory-audit-events.js";
export {
  MEMORY_AUDIT_EVENT_KINDS,
  MEMORY_AUDIT_EVENT_SCHEMA_VERSION,
  MEMORY_AUDIT_EVENT_SUMMARY_MAX_CHARS,
} from "./memory-audit-events.js";

// ─── Record validators + discriminator helpers ────────────────────────────────
export {
  assertNeverMemoryType,
  isMemoryEdge,
  isMemoryRecord,
  validateMemoryRecord,
} from "./memory-record-validation.js";

export {
  memoryWordSegments,
  normalizeMemoryText,
  sameMemoryWord,
  tokenizeMemoryText,
  wholeMemoryWords,
} from "./memory-text.js";
