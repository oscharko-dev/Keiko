// Re-export shim: wire-safe gateway contract types live in @oscharko-dev/keiko-contracts
// (issue #158). Credential-bearing / port shapes (ModelProviderConfig, GatewayConfig,
// CircuitBreakerConfig, ProviderAdapter, Clock, CircuitState, CircuitBreakerStatus) STAY here
// so contracts never carries an apiKey-shaped surface (ADR-0019 direction 1 contracts-leaf).
// `verbatimModuleSyntax` is on, so type-only names use `export type`.

import type {
  AtlassianNetworkConfig,
  ModelCapability,
  NormalizedResponse,
  GatewayRequest,
  ProviderEndpointStyle,
  RealtimeAuthMode,
  VoicePersona,
} from "@oscharko-dev/keiko-contracts";
import type { GroundingLimits } from "@oscharko-dev/keiko-contracts/bff-wire";
import type { OwnAssessmentPolicy } from "@oscharko-dev/keiko-contracts/runtime/grounded-assessment";

export type {
  ModelKind,
  CostClass,
  LatencyClass,
  ModelTokenAccountingSource,
  ModelTokenAccounting,
  ModelReasoningEffort,
  InfillingAlignment,
  ModelCapability,
  ModelCapabilityPricing,
  CompletionInteractionMode,
  CompletionDegradeReason,
  CompletionModelSelection,
  ChatMessage,
  ChatMessageContentPart,
  ChatMessageFileContentPart,
  ChatMessageImageUrlContentPart,
  ChatMessageTextContentPart,
  ToolDefinition,
  ToolCallingVerification,
  ResponseFormat,
  GatewayRequest,
  GatewaySamplingParameterIssue,
  GatewaySamplingParameterName,
  GatewaySamplingParameters,
  NormalizedToolCall,
  UsageMetadata,
  NormalizedResponse,
  FinishReason,
  StreamDelta,
  StreamEvent,
  VoiceProviderLocality,
  VoicePersona,
  VoiceProfile,
  VoiceUnavailableReason,
  VoiceTransportPosture,
  VoiceCapabilityResolution,
  VoiceProviderAvailability,
} from "@oscharko-dev/keiko-contracts";
export {
  CONVERSATION_CAPABILITY_CONTRACT_VERSION,
  MODEL_REASONING_EFFORTS,
  isCodingWorkbenchModel,
  GATEWAY_TEMPERATURE_RANGE,
  GATEWAY_TOP_P_RANGE,
  VOICE_PROVIDER_LOCALITIES,
  VOICE_PERSONAS,
  assertValidGatewaySamplingParameters,
  isValidGatewaySamplingParameters,
  isValidGatewayTemperature,
  isValidGatewayTopP,
  isConfiguredVoiceProvider,
  describeVoiceProviderAvailability,
  listVoicePersonas,
  validateGatewaySamplingParameters,
} from "@oscharko-dev/keiko-contracts/runtime/gateway";

// ─── Provider configuration (credential-bearing — STAYS local) ────────────────

// The sensitive persona → provider-voice-id mapping (Issue #1557, ADR-0094 D2). `voiceId` is a
// provider-sensitive string (ADR-0100 D6 treats provider voice identifiers as sensitive metadata),
// so it sits beside `apiKey` on the credential tier and NEVER crosses to contracts. The browser only
// ever learns which personas exist (the content-free `ModelCapability.supportedVoicePersonas` enum
// derived from this mapping at parse time), never the voice id behind a persona.
export interface VoicePersonaVoice {
  readonly persona: VoicePersona;
  readonly voiceId: string;
}

// The endpoint-protocol unions moved to the contract seam so the UI upload parser and the server
// setup route validate against the same wire values without importing this package (#3037
// follow-up; ADR-0019 keeps keiko-ui off the gateway package). Re-exported here so every
// existing consumer keeps its import path.
export type { ProviderEndpointStyle, RealtimeAuthMode };
export type OutputTokenParameter = "max_tokens" | "max_completion_tokens";

export interface ModelProviderConfig {
  readonly modelId: string;
  /** Actual setup origin; absent on legacy/configured rows without source evidence. */
  readonly catalogOrigin?: "discovered" | "explicit" | undefined;
  readonly baseUrl: string;
  readonly apiKey: string;
  /** Credential source for a discovered alias; never projected to the frontend. */
  readonly apiKeySourceModelId?: string | undefined;
  /** Existing durable reference underneath transient env overrides; credential-tier only. */
  readonly apiKeySecretRef?: string | undefined;
  readonly apiKeyHeaderName?: string | undefined;
  /**
   * Set by Gateway Setup only when it proved that this provider (a voice provider today) rides the
   * verified gateway connection (same endpoint, header and credential); absent on a provider with
   * its own key, even on the gateway's address. A team export hands the team token only to a
   * marked provider. Closed vocabulary; credential-tier, never projected to the browser.
   */
  readonly credentialOrigin?: "gateway-connection" | undefined;
  readonly endpointStyle?: ProviderEndpointStyle | undefined;
  readonly apiVersion?: string | undefined;
  readonly realtimeAuthMode?: RealtimeAuthMode | undefined;
  readonly outputTokenParameter?: OutputTokenParameter | undefined;
  /** Explicit deployment protocol contract; never inferred from a model display alias. */
  readonly reasoningContinuation?: "required-with-tools" | undefined;
  /** Use the configured LiteLLM proxy's authenticated token-counting endpoint. */
  readonly tokenCounter?: "litellm" | undefined;
  /** Opt-in protocol requirement, independent of the model alias and reasoning display. */
  readonly reasoningHistory?: "required-with-tools" | "current-turn" | undefined;
  /** Qualified provider wire spelling; default is the DeepSeek-compatible reasoning_content. */
  readonly reasoningHistoryField?: "reasoning_content" | "reasoning" | undefined;
  /**
   * SHA-256 digest of the deployment the gateway reported behind this alias when it was last
   * discovered (the underlying model identity of every replica, never the raw values). Present
   * only once a discovery observed one. It joins `toolCallingConfigurationFingerprint`, so an
   * alias the gateway re-points to another deployment can no longer carry the tool-calling proof
   * of the previous one (#3905). Absent means no deployment was ever observed, which leaves the
   * fingerprint exactly as it was before this field existed.
   */
  readonly deploymentIdentitySha256?: string | undefined;
  // Bounds ONE attempt. The whole buffered call is bounded by the budget `providerRequestBudgetMs`
  // (resilience.ts) derives from this and `maxRetries`.
  readonly timeoutMs: number;
  // Present (true) only when the stored configuration named `timeoutMs` itself, whatever its value:
  // an operator's explicit choice, which an explicit check never lifts (#4351). Absent means the
  // conversational default applied. Not part of any capability fingerprint.
  readonly timeoutConfigured?: true | undefined;
  readonly maxRetries: number;
  readonly retryBaseDelayMs: number;
  readonly egress?: OutboundHttpEgressConfig | undefined;
  // Persona → provider voice-id mapping for this voice provider (Issue #1557, ADR-0094 D2). Present
  // only on voice providers that advertise speech output or realtime voice. Credential-tier: dropped
  // by omission from `toSafeObject`'s allowlist and never serialised to the browser.
  readonly voiceProfiles?: readonly VoicePersonaVoice[] | undefined;
  // Per-provider circuitBreaker override (audit KEIKO-0167). Optional and present-only: when
  // undefined the gateway constructs the provider's CircuitBreaker with the top-level
  // GatewayConfig.circuitBreaker policy, so every existing config keeps parsing and behaving
  // unchanged. Operators can single out a flaky provider (e.g. a LiteLLM proxy) with a more
  // forgiving threshold/cooldown, or tighten a latency-sensitive provider, without changing the
  // shared default for the rest.
  readonly circuitBreaker?: CircuitBreakerConfig | undefined;
}

// The request and response shape a rerank endpoint speaks (#4821). `cohere` (the default) is
// `POST {baseUrl}/rerank` with `documents` and `top_n`, answered by `results[]`: LiteLLM, vLLM,
// llama.cpp, Jina, Infinity and Cohere. `tei` is Hugging Face Text Embeddings Inference: `texts`
// in, a bare `[{ index, score }]` array out.
export type RerankApiDialect = "cohere" | "tei";

export interface RerankerConfig {
  readonly modelId: string;
  readonly api?: RerankApiDialect | undefined;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly apiKeyHeaderName?: string | undefined;
  readonly timeoutMs: number;
  /**
   * Set by Gateway Setup only when it proved that the reranker rides the verified gateway
   * connection (same endpoint, header and credential); absent on a reranker with its own key, even
   * on the gateway's address. A team export hands the team token only to a marked reranker.
   */
  readonly credentialOrigin?: "gateway-connection" | undefined;
  readonly egress?: OutboundHttpEgressConfig | undefined;
}

export interface HostCertificate {
  /** `host:port` of the HTTPS address, port always written; see `tlsAuthority`. */
  readonly authority: string;
  readonly caPath: string;
}

export interface OutboundHttpEgressConfig {
  /** Internal narrowing constraints; never parsed from environment or generic egress config. */
  readonly registryLogin?: import("@oscharko-dev/keiko-security").RegistryLoginObserver | undefined;
  readonly requiredTargetClass?: "public" | "private" | "loopback";
  readonly deniedLoopbackPorts?: readonly number[];
  readonly httpProxy?: string | undefined;
  readonly httpsProxy?: string | undefined;
  readonly noProxy?: readonly string[] | undefined;
  readonly caBundlePath?: string | undefined;
  /**
   * Set only on the egress of a model connection, from `GatewayConfig.gatewayCertificates`. Each is
   * trusted in addition to the usual authorities, only for TLS to exactly that host and port, never
   * for a proxy hop.
   */
  readonly hostCertificates?: readonly HostCertificate[] | undefined;
  readonly allowPrivateNetwork?: boolean | undefined;
  // Narrow, non-config-file, non-env-mapped opt-in set ONLY by the model-gateway setup route
  // after its own dedicated KEIKO_ALLOW_LINK_LOCAL_GATEWAY-gated check has already approved the
  // exact submitted baseUrl (AUDIT-SEC-002 follow-up). Unlike `allowPrivateNetwork`, this may
  // re-permit the "metadata"/"link-local" target classes -- never "multicast"/"unspecified", and never via a
  // generic env var, so it cannot silently widen the crawler/manual-fetcher SSRF surface.
  readonly allowLinkLocalAndMetadata?: boolean | undefined;
  // Set ONLY by the #2387 research-egress config. "loopback" is permitted by default because
  // gatewayFetch also serves loopback sidecar traffic; research egress opts into the stricter
  // posture where a loopback target is blocked, so a public research fetch can never be steered
  // at a local service. It only tightens (never widens) the SSRF surface.
  readonly denyLoopback?: boolean | undefined;
  // Opt-in, off by default (ADR-0038 D6). When a forward proxy is configured for this request,
  // gatewayFetch normally cannot apply its DNS-based address policy (enforceOutboundTargetPolicy's
  // dnsLookup step): the proxy resolves the target hostname independently at its own connect time,
  // so a pre-proxy lookup cannot be trusted as rebinding protection (see
  // refuseUnpinnableResearchEgress's doc comment in http.ts) and is skipped rather than pretending
  // to guard something it cannot. Setting this flag makes gatewayFetch resolve and vet the target's
  // DNS itself, the same way it already does for the unproxied path (AUDIT-SEC-001), and then pin
  // the proxy's own CONNECT tunnel (or, for a plain-HTTP target, the forwarded absolute-URI) to
  // that exact vetted address — closing the gap instead of masking it. Like `denyLoopback`, this
  // only tightens the SSRF surface and is never config-file/env-mapped; a caller must construct it
  // explicitly, because a proxy that filters CONNECT/forwarded requests by hostname (a legitimate,
  // common corporate-proxy pattern) would see an IP-literal target instead and could reject it —
  // an operator must confirm their proxy tolerates that before opting in.
  readonly pinProxiedConnectTarget?: boolean | undefined;
  // Explicit deployment acknowledgement for ordinary proxied HOSTNAME egress. Keiko cannot
  // validate a proxy's independently-resolved address at connect time, so this delegates the
  // blocked-address policy to that proxy; it is not proof that the proxy enforces it. This
  // config-file-only acknowledgement never relaxes research, literal-address, or private/metadata
  // address-class denials.
  readonly acknowledgeProxiedHostnamePolicy?: boolean | undefined;
}

export interface CircuitBreakerConfig {
  readonly failureThreshold: number;
  readonly cooldownMs: number;
  readonly halfOpenProbes: number;
}

export interface FigmaConnectorConfig {
  readonly accessToken?: string | undefined;
}

/**
 * Server-owned branding for generated PR descriptions (#3398). `logoUrl` is an operator-declared
 * candidate only — never trusted as-is downstream. `resolvePrDescriptionBrandingFromConfig`
 * (config.ts) is the sole place that turns it into a `PrDescriptionBranding`, reusing
 * `validatedPrDescriptionLogoUrl` (prDescription/render.ts) to decide whether it actually clears
 * the immutable public HTTPS SVG bar; an absent or invalid value falls back to text-only
 * attribution rather than failing config load, since branding is decorative, never load-bearing.
 */
export interface GatewayBrandingConfig {
  readonly logoUrl?: string | undefined;
}

/**
 * Server-owned policy for grounded answers (PR #3678, ADR-0144). `ownAssessment` decides whether a
 * grounded answer may add Keiko's own, labelled assessment beside the source-backed part; absent
 * means the default, `allowed`. `disabled` keeps answers to the sources only.
 */
export interface GroundedAnswersConfig {
  readonly ownAssessment?: OwnAssessmentPolicy | undefined;
}

// An operator switch for a coding-experience default (owner decision 2026-10-06): absent means
// "on"; only an explicit "off" opts out.
export type GatewayFeatureSwitch = "on" | "off";

export interface RetrievalModelsConfig {
  readonly embeddingModelId: string;
}

export interface GatewayConfig {
  /** Model ids withheld at startup until the operator restores their credentials. */
  readonly modelsMissingCredentials?: readonly string[];
  /** File-owned exact connector targets; setup requests cannot create or widen this block. */
  readonly atlassian?: AtlassianNetworkConfig;
  readonly providers: readonly ModelProviderConfig[];
  readonly circuitBreaker: CircuitBreakerConfig;
  // #3873: how long a coding-workbench call keeps retrying a transiently unavailable provider and
  // waits through an open breaker, in milliseconds. Absent means GATEWAY_CODING_OUTAGE_WINDOW_MS
  // (30 minutes); 0 switches the policy off, so coding calls keep the provider's attempt count and
  // the fail-fast breaker like every other surface.
  readonly codingOutageWindowMs?: number | undefined;
  // #3873 (lab ledger F2): whether the Coding Workbench's sidecar model profile streams the answer
  // to the coding runtime as the provider produces it. Absent means "on" wherever the model's
  // capability streams; "off" restores the buffered answer.
  readonly codingStreaming?: GatewayFeatureSwitch | undefined;
  // #3878: whether a call that asks for reasoning delivery (`GatewayCallRequest.reasoningDelivery`,
  // set by the coding sidecar route alone) forwards the model's reasoning (`reasoning_content`) so
  // the Workbench can show it. Absent means "on"; with "off" the gateway still parses the
  // reasoning and discards it. Every other surface always discards it.
  readonly codingReasoningDisplay?: GatewayFeatureSwitch | undefined;
  /**
   * Company certificates a person added in model setup (FU-1224-06.15). They reach the model
   * connections only: `egress`, which every other outbound tool reads, never carries them.
   */
  readonly gatewayCertificates?: readonly HostCertificate[] | undefined;
  readonly capabilities?: readonly ModelCapability[] | undefined;
  readonly grounding?: Partial<GroundingLimits> | undefined;
  readonly reranker?: RerankerConfig | undefined;
  /** Explicit Off in Settings. An absent reranker without this marker can be discovered. */
  readonly rerankerDisabled?: true | undefined;
  // The ONE central embedding model of Knowledge Pods (#4821). Absent keeps the deterministic
  // choice: the cheapest configured embedding provider first.
  readonly retrieval?: RetrievalModelsConfig | undefined;
  readonly egress?: OutboundHttpEgressConfig | undefined;
  readonly figma?: FigmaConnectorConfig | undefined;
  readonly branding?: GatewayBrandingConfig | undefined;
  readonly groundedAnswers?: GroundedAnswersConfig | undefined;
}

// ─── Provider adapter interface (runtime port — STAYS local) ──────────────────

// A single chunk emitted by the streaming chat path. Content deltas arrive as
// `delta` chunks (one per provider token group); the model's reasoning (`reasoning_content`,
// #3878) arrives as separate `reasoning` chunks and never inside a `delta`; a terminal `done`
// chunk carries the fully assembled, redacted NormalizedResponse. Tool calls are assembled from
// their fragments and bound against the advertised catalog before they appear, on `done` only.
// The gateway yields `reasoning` chunks only on a call that asks for reasoning delivery
// (`GatewayCallRequest.reasoningDelivery`) while `GatewayConfig.codingReasoningDisplay` is not
// "off"; every other consumer never sees one.
export type GatewayStreamChunk =
  | { readonly type: "delta"; readonly token: string }
  | { readonly type: "reasoning"; readonly token: string }
  | { readonly type: "done"; readonly response: NormalizedResponse };

// The bounds of one streamed read (ADR-0003): `silenceMs` is the longest the provider may stay
// silent (before its response starts, until its first data event and between two data events), and
// `budgetMs` the most the whole read may take, however live.
export interface StreamReadBounds {
  readonly silenceMs: number;
  readonly budgetMs: number;
}

export interface ProviderAdapter {
  /** Adapter-owned admission immediately before every HTTP synthesis dispatch, including compatibility retry. */
  readonly attemptAdmissionBoundary?: "transport" | undefined;
  readonly call: (
    request: GatewayRequest,
    config: ModelProviderConfig,
  ) => Promise<NormalizedResponse>;
  // Optional streaming variant. Absent on adapters that only support buffered calls;
  // the Gateway synthesises a single delta+done from `call` in that case. With `bounds` it reads
  // the answer of a buffered attempt, bounded by them instead of one `timeoutMs`.
  readonly callStream?: (
    request: GatewayRequest,
    config: ModelProviderConfig,
    bounds?: StreamReadBounds,
  ) => AsyncIterable<GatewayStreamChunk>;
}

// ─── Clock interface (injectable for deterministic tests — STAYS local) ───────

export interface Clock {
  readonly now: () => number;
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

// ─── Circuit-breaker observable state (STAYS local) ──────────────────────────

export type CircuitState = "closed" | "open" | "half-open";

export interface CircuitBreakerStatus {
  readonly modelId: string;
  readonly state: CircuitState;
  readonly consecutiveFailures: number;
  readonly openedAt: number | null;
}
