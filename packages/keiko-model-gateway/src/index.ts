// Public barrel for the model gateway: wire/config types, the Gateway orchestrator,
// capability helpers, config loaders, model selection, and the typed error taxonomy.
// Low-level provider adapters, HTTP transport, response normalization, and retry primitives
// for PRODUCTIVE chat calls are intentionally kept off this surface so productive calls
// cannot bypass Gateway routing.
//
// Carve-out (#192): the OpenAI-compatible embeddings transport (`requestOpenAIEmbedding`)
// IS exported as the default `OpenAIEmbeddingAdapter.request` implementation. This is the
// `OpenAIEmbeddingAdapter` injection port for `verifyEmbeddingCapability` — an out-of-band
// capability probe, not a productive model call. Productive embedding flows still compose
// the adapter behind the Local Knowledge Connector orchestrator (#196), so the Gateway-
// routing invariant is preserved.

export { KEIKO_MODEL_GATEWAY_VERSION } from "./version.js";
export { ReasoningHistoryUnavailableError } from "./reasoning-history.js";
// The one projection every tool definition passes on its way to an OpenAI-compatible provider.

export type {
  CircuitBreakerConfig,
  CircuitBreakerStatus,
  CircuitState,
  ChatMessage,
  Clock,
  CostClass,
  FinishReason,
  GatewayBrandingConfig,
  GatewayConfig,
  GatewayRequest,
  GatewayStreamChunk,
  InfillingAlignment,
  LatencyClass,
  ModelCapability,
  ModelCapabilityPricing,
  CompletionInteractionMode,
  CompletionDegradeReason,
  CompletionModelSelection,
  ModelKind,
  ModelProviderConfig,
  OutputTokenParameter,
  ProviderEndpointStyle,
  RealtimeAuthMode,
  NormalizedResponse,
  NormalizedToolCall,
  OutboundHttpEgressConfig,
  ProviderAdapter,
  ResponseFormat,
  RerankApiDialect,
  RerankerConfig,
  RetrievalModelsConfig,
  StreamDelta,
  StreamEvent,
  ToolDefinition,
  ToolCallingVerification,
  UsageMetadata,
  VoicePersona,
  VoicePersonaVoice,
  VoiceProviderAvailability,
  GatewaySamplingParameterIssue,
  GatewaySamplingParameterName,
  GatewaySamplingParameters,
  ModelReasoningEffort,
} from "./types.js";

export {
  GATEWAY_TEMPERATURE_RANGE,
  GATEWAY_TOP_P_RANGE,
  MODEL_REASONING_EFFORTS,
  assertValidGatewaySamplingParameters,
  isValidGatewaySamplingParameters,
  isValidGatewayTemperature,
  isValidGatewayTopP,
  validateGatewaySamplingParameters,
} from "./types.js";

export {
  CAPABILITY_REGISTRY,
  assumedChatCapability,
  createDefaultChatCapability,
  createDefaultEmbeddingCapability,
  EMBEDDING_ID_PATTERN,
  explainConversationIneligibility,
  findCapability,
  INFILLING_ALIGNMENTS,
  isAlignedInfillingModel,
  isAsYouTypeCompletionModel,
  isConfiguredVoiceProvider,
  isConversationEligibleModel,
  isLikelyEmbeddingModelId,
  isCompleteRealtimeVoiceCapability,
  isVoiceCapability,
  describeVoiceProviderAvailability,
  listCapabilities,
  listVoicePersonas,
  modelSupportsInfilling,
  modelSupportsRealtimeVoice,
  modelSupportsSpeechInput,
  modelSupportsSpeechOutput,
  resolveCostClass,
  resolveVoiceCapabilityFromCapabilities,
  selectCheapest,
  selectCompletionModelFromCapabilities,
  selectRealtimeVoiceCapability,
  selectSpeechInputCapability,
  selectSpeechOutputCapability,
  VOICE_PERSONAS,
  VOICE_PROVIDER_LOCALITIES,
  type CapabilityQuery,
  type CompletionSelectionOptions,
  type ConversationIneligibilityReason,
  type VoiceCapabilityResolution,
  type VoiceProfile,
  type VoiceProviderLocality,
  type VoiceResolutionOptions,
  type VoiceTransportPosture,
  type VoiceUnavailableReason,
} from "./capabilities.js";

export { CAPABILITY_DATA } from "./capabilities.data.js";

// Endpoint-protocol wire values live in the contract seam (#3037 follow-up); re-exported here so
// gateway consumers keep one import surface.
export {
  PROVIDER_ENDPOINT_STYLES,
  REALTIME_AUTH_MODES,
} from "@oscharko-dev/keiko-contracts/runtime/gateway";

export {
  apiKeyHeaderValue,
  DEFAULT_API_KEY_HEADER_NAME,
  DEFAULT_CIRCUIT_BREAKER_CONFIG,
  DEFAULT_COOLDOWN_MS,
  DEFAULT_FAILURE_THRESHOLD,
  DEFAULT_HALF_OPEN_PROBES,
  GATEWAY_CONFIG_SCHEMA_VERSION,
  loadConfigFromFile,
  loadEgressConfigFromFile,
  normalizeApiKeyHeaderName,
  parseGatewayConfig,
  resolveOutboundHttpEgressConfig,
  resolvePrDescriptionBrandingFromConfig,
  toolCallingConfigurationFingerprint,
  toSafeObject,
  TOOL_CALLING_VERIFICATION_MAX_AGE_MS,
  validateBaseUrl,
  type EnvSource,
  type ParseGatewayConfigOptions,
  type SafeGatewayConfig,
  type SafeProviderConfig,
  type SafeRerankerConfig,
} from "./config.js";

// The ONE env-only Model Gateway provider-admission formula (config.ts's own comment on it):
// appended here rather than folded into the export block above so this file stays append-only
// for this addition (KEIKO-final-audit F13/F24).
export { hasConfiguredEnvModelProvider } from "./config.js";

export {
  Gateway,
  type ContextWindowReport,
  type GatewayCallRequest,
  type GatewayDeps,
  type GatewaySpendBudget,
  type GatewaySpendReservation,
} from "./gateway.js";

// The caller-supplied correlation context a `GatewayCallRequest` may carry (ADR-0173 D5). Exported
// so a `ModelPort`/`ChatModel` caller outside this package can build one without reaching past the
// public surface into `./observability.js` directly.
export { type ModelGatewayLogContext } from "./observability.js";

// The provider-specific detail (HTTP status, server-supplied retry-after) a `ProviderError`/
// `RateLimitError` already types and redacts at construction (ADR-0173 D5 g26). Exported so the
// keiko-server diagnostic call sites that turn a GatewayError into an HTTP/SSE response can fold
// the same detail into their operator diagnostic that `resilience.ts`'s own retry lines already
// carry, instead of re-deriving it from the error a second time.
export { providerErrorDetail, type ProviderErrorDetail } from "./resilience.js";

// What a call tells a caller that asked to hear it (`GatewayCallRequest.retryObserver`, #3873
// review): a retry of an unavailable provider was scheduled, the call's admission began to wait for
// the circuit breaker or a provider cooldown, or a retried or held call settled.
export type { GatewayRetryNotice, GatewayRetryObserver } from "./resilience.js";

// Fetch-seam and Clock replay doubles (ADR-0173 D5, §7.3): deterministic reconstruction of a
// gateway call's retry/circuit-breaker behaviour from a scripted HTTP transcript, one layer below
// `createScriptedModelPort` (`@oscharko-dev/keiko-evaluations`).
export {
  createScriptedGatewayClock,
  createScriptedGatewayFetch,
  type GatewayClockScript,
  type GatewayReplayScriptEntry,
} from "./replay.js";

export {
  discoverGatewayContextWindow,
  requestGatewayReadinessChatCompletion,
  readGatewayReadinessChatCompletionResponse,
  type GatewayContextWindowDiscovery,
  type GatewayContextWindowDiscoveryRequest,
  type GatewayReadinessChatCompletionRequest,
} from "./readiness-probe.js";

export {
  assertConfiguredModel,
  findConfiguredCapability,
  listConfiguredCapabilities,
  listSafeConfiguredCapabilities,
  resolveVoiceCapability,
  selectCompletionModel,
  selectConfiguredModel,
  selectRealtimeVoiceModel,
  selectSpeechOutputModel,
  selectSpeechToTextModel,
  selectVoicePersonaVoice,
  resolveCodingSafeSidecarGatewayProfile,
  type ConfiguredCapabilityProvider,
  type ConfiguredCapabilitySource,
  type ModelSelectionQuery,
  type ResolveCodingSafeSidecarGatewayProfileOptions,
} from "./model-selection.js";

export {
  requestSpeechToText,
  type SpeechToTextErrorKind,
  type SpeechToTextOutcome,
  type SpeechToTextRequest,
  type SpeechToTextSuccess,
} from "./speech-to-text-adapter.js";

export {
  MAX_SPEECH_AUDIO_BYTES,
  requestTextToSpeech,
  requestTextToSpeechStream,
  type SpeechResponseFormat,
  type TextToSpeechErrorKind,
  type TextToSpeechOutcome,
  type TextToSpeechRequest,
  type TextToSpeechStreamOutcome,
  type TextToSpeechStreamSuccess,
  type TextToSpeechSuccess,
} from "./text-to-speech-adapter.js";

export {
  DEFAULT_REALTIME_STREAMING_TRANSCRIPTION_MODEL,
  DEFAULT_REALTIME_TRANSCRIPTION_MODEL,
  DEFAULT_REALTIME_TRANSCRIPTION_DELAY,
  DEFAULT_REALTIME_TURN_DETECTION,
  DEFAULT_REALTIME_VAD_PREFIX_PADDING_MS,
  DEFAULT_REALTIME_VAD_SILENCE_DURATION_MS,
  DEFAULT_REALTIME_VAD_THRESHOLD,
  DEFAULT_REALTIME_VOICE,
  MAX_SDP_BYTES,
  REALTIME_VOICES,
  isRealtimeVoice,
  requestRealtimeNegotiation,
  resolveRealtimeVoice,
  type RealtimeVoice,
  type RealtimeSessionType,
  type RealtimeTranscriptionDelay,
  type RealtimeNegotiationErrorKind,
  type RealtimeNegotiationOutcome,
  type RealtimeNegotiationRequest,
  type RealtimeNegotiationSuccess,
} from "./realtime-voice-adapter.js";

export {
  EMBEDDING_INSTRUCTION_VERSION,
  EMBEDDING_NORMALIZATION,
  assertCompatibleEmbeddingIdentity,
  embeddingIdentityHardeningStatus,
  embeddingSpaceFingerprintForVectors,
  l2NormalizeVector,
  invalidateEmbeddingCapability,
  vectorL2Norm,
  verifyEmbeddingCapability,
  type EmbeddingCapabilityCheck,
  type EmbeddingFailureReason,
  type EmbeddingIdentityHardeningStatus,
  type EmbeddingIdentityWarning,
  type EmbeddingProbeOptions,
  type OpenAIEmbeddingAdapter,
} from "./embedding.js";

export {
  requestOpenAIEmbedding,
  requestOpenAIEmbeddingBatch,
  type OpenAIEmbeddingBatchOutcome,
  type OpenAIEmbeddingBatchRequest,
  type OpenAIEmbeddingErrorKind,
  type OpenAIEmbeddingOutcome,
  type OpenAIEmbeddingRequest,
  type OpenAIEmbeddingSuccess,
} from "./openai-embedding-adapter.js";

export {
  requestLiteLLMRerank,
  type LiteLLMRerankRequest,
  type RerankErrorKind,
  type RerankOutcome,
  type RerankRequest,
  type RerankResult,
  type RerankSuccess,
} from "./rerank-adapter.js";

export { redact } from "@oscharko-dev/keiko-security";

export {
  AuthenticationError,
  CancelledError,
  CircuitOpenError,
  ConfigInvalidError,
  ContextOverflowError,
  CallerAttemptAdmissionError,
  ERROR_CODES,
  GatewayEgressError,
  GatewayError,
  MalformedToolCallError,
  ModelRefusalError,
  ProviderError,
  RateLimitError,
  TimeoutError,
  TransportError,
  UnknownModelError,
  type ErrorCode,
  type GatewayEgressErrorCode,
} from "@oscharko-dev/keiko-security/errors/gateway";

// Quality Intelligence sub-module (Epic #270, Issue #279). Exposed under a namespace so
// callers reach typed task profiles, the prompt-segmentation seam, the capability gate,
// the safe-error taxonomy, and (post-M3) the dispatcher via a single import surface.
export * as QualityIntelligence from "./qualityIntelligence/index.js";
// Flat re-exports of the QI dispatcher surface so downstream orchestration packages
// (Issue #273 keiko-workflows runners) avoid namespace plumbing on hot paths.
export {
  QualityIntelligenceSafeErrorException,
  createInMemoryReplayCache,
  deriveReplayCacheKey,
  dispatchQualityIntelligenceRequest,
  isCacheable,
  type QualityIntelligenceBudgetState,
  type QualityIntelligenceCancellationHandle,
  type QualityIntelligenceReplayCachePort,
  type QualityIntelligenceSafeError,
  type QualityIntelligenceSafeErrorCode,
} from "./qualityIntelligence/index.js";
export type {
  QualityIntelligenceDispatcherArgs,
  QualityIntelligenceDispatcherResult,
} from "./qualityIntelligence/dispatcher.js";

// Prompt Enhancer sub-module (Epic #1307, Issue #1310; ADR-0044 §1). Exposed under a namespace,
// mirroring Quality Intelligence, so callers reach the generation-profile execution catalog, the
// deterministic planner, the structured generator, the provider-neutral renderers, and the validate
// primitives used by the workflow's optional model-assisted refinement stage.
export * as PromptEnhancer from "./promptEnhancer/index.js";
export * as PrDescription from "./prDescription/index.js";

export {
  createGatewayToolCatalogBridge,
  GatewayToolCatalogError,
  toolCallCorrector,
} from "./toolCatalogBridge.js";
export { ProviderResponseInvalidError } from "@oscharko-dev/keiko-security/errors/gateway";
export { ResponseRedactionError } from "./openai-adapter.js";
export type { GatewayToolCatalogBridge } from "./toolCatalogBridge.js";

export { cancellableDelay } from "./resilience.js";

// The public model catalogue that ships with the product (#4980): offline lookups, never a registry.
export {
  catalogSpendLimitPricing,
  listCatalogModels,
  lookupCatalogModel,
  MODEL_CATALOG_PROVENANCE,
  type CatalogModel,
  type CatalogPriceTier,
  type CatalogPricing,
  type CatalogProvenance,
  type CatalogProviderId,
  type CatalogReasoning,
  type CatalogTimeOfDayFactor,
  type CatalogTokenPrices,
} from "./model-catalog/index.js";
