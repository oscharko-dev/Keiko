// Public surface of @oscharko-dev/keiko-memory-retrieval (Epic #204 child #210).
// Keeping this file the SOLE entry point prevents downstream packages from reaching into
// private modules (ADR-0019 trust rule 7). Internal modules are package-private.
//
// Every function in this barrel is pure: same input + same MemoryQueryPort responses =>
// byte-identical output. The package never reads a clock, never invokes randomness, never
// touches the filesystem. The caller supplies nowMs through MemoryRetrievalRequest and
// owns the vault behind the MemoryQueryPort seam.

export { KEIKO_MEMORY_RETRIEVAL_VERSION } from "./version.js";

// ─── Errors ──────────────────────────────────────────────────────────────────
export { RetrievalError, type RetrievalErrorCode } from "./errors.js";

// ─── Public type surface ─────────────────────────────────────────────────────
export {
  DEFAULT_BUDGET_TOKENS,
  DEFAULT_LIST_BY_SCOPE_MAX_RESULTS,
  DEFAULT_MAX_INCLUDED,
  DEFAULT_RANKING_WEIGHTS,
  DEFAULT_SEMANTIC_MIN_SCORE,
  DEFAULT_STALE_CONFIDENCE_THRESHOLD,
  type AssembledContext,
  type IncludedMemory,
  type IncludedSubscores,
  type ListByScopeOptions,
  type MemoryBudget,
  type MemoryContextBlock,
  type MemoryContextBlockEntry,
  type MemoryValueVersion,
  type MemoryQueryPort,
  type MemoryValidityView,
  type MemoryRetrievalRequest,
  type MemoryWordBackground,
  type MemoryRetrievalResult,
  type OmittedMemory,
  type OmittedReason,
  type RankingFusionMode,
  type RankingWeights,
} from "./types.js";

// ─── Retrieval suppression ────
export {
  isMemorySuppressed,
  type SuppressionReason,
  type SuppressionResult,
} from "./suppression.js";

// ─── Ranking primitives + orchestration ──────────────────────────────────────
export {
  MIN_BACKGROUND_DOCUMENTS,
  wordBackgroundState,
  commonWordsOf,
  poolWordsOf,
  tokenize,
  lexicalRelevance,
  sharedInformativeWordCount,
  type CommonWords,
  type PoolWords,
} from "./relevance.js";
export { recencyScore, RECENCY_HALF_LIFE_MS } from "./recency.js";
export {
  reinforcementStrength,
  buildStrengthById,
  STRENGTH_HALF_LIFE_MS,
  STRENGTH_FREQUENCY_SATURATION,
  type MemoryAccessStat,
} from "./strength.js";
export { graphProximityScore } from "./graph.js";
export {
  rankMemories,
  sourceImportance,
  RRF_K,
  type RankMemoriesOptions,
  type RankMemoriesQuery,
} from "./ranking.js";

// ─── Diversity (MMR) ─────────────────────────────────────────────────────────
export {
  cosineSimilarity,
  reorderByMmr,
  DEFAULT_MMR_LAMBDA,
  type MmrItem,
  type MmrSameFact,
} from "./diversity.js";

// ─── Context assembly ────────────────────────────────────────────────────────
export {
  assembleContextBlock,
  estimateTokens,
  renderMemoryContextEntry,
  isMemoryContextContinuationLine,
  TOKEN_PER_WORD_RATIO,
  type AssembleContextOptions,
} from "./context.js";

// ─── Top-level retrieval ─────────────────────────────────────────────────────
export { poolWordsInScopes, retrieveMemoryContext, type ScopePool } from "./retrieve.js";
export { memorySourceSha256, memorySourceText } from "./source-digest.js";

// ─── Standing profile (#4228) ────────────────────────────────────────────────
export {
  DEFAULT_STANDING_PROFILE_CAPS,
  STANDING_PROFILE_TYPES,
  compareStandingProfileOrder,
  isStandingFact,
  standingProfileIneligibility,
  standingProfileSuccession,
  standingProfileWithout,
  selectStandingProfile,
  type StandingProfile,
  type StandingProfileCandidate,
  type StandingProfileCaps,
  type StandingProfileDropReason,
  type StandingProfileEntry,
  type StandingProfileOrderKey,
} from "./profile.js";
