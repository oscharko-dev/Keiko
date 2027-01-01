import { reasoningContinuationRouteDigest } from "./provider-identity.js";
import {
  COST_RANK,
  assumedChatCapability,
  createDefaultEmbeddingCapability,
  isLikelyEmbeddingModelId,
  isCompleteRealtimeVoiceCapability,
  listCapabilities,
  modelSupportsRealtimeVoice,
  modelSupportsSpeechOutput,
  resolveVoiceCapabilityFromCapabilities,
  selectRealtimeVoiceCapability,
  selectSpeechInputCapability,
  selectSpeechOutputCapability,
  selectCompletionModelFromCapabilities,
  type CompletionSelectionOptions,
  type VoiceResolutionOptions,
} from "./capabilities.js";
import { ConfigInvalidError } from "@oscharko-dev/keiko-security/errors/gateway";
import type {
  CompletionModelSelection,
  GatewayConfig,
  ModelCapability,
  ModelKind,
  ModelProviderConfig,
  ModelTokenAccounting,
  RetrievalModelsConfig,
  VoiceCapabilityResolution,
  VoicePersona,
} from "./types.js";
import type {
  CodingWorkbenchModelSource,
  CodingWorkbenchSidecarGatewayProjection,
  CodingWorkbenchSidecarGatewayResult,
  CodingWorkbenchSidecarGatewayUnavailableReason,
  GatewayVerificationState,
} from "@oscharko-dev/keiko-contracts";
import { UNVERIFIED_GATEWAY } from "@oscharko-dev/keiko-contracts/runtime/gateway-verification";
import {
  deriveContextProfileFromCapability,
  type ContextProfile,
} from "@oscharko-dev/keiko-contracts/runtime/context-engineering";
import {
  codingWorkbenchModelEligibility,
  conversationDefaultRank,
  isToolCallingVerificationFresh,
} from "@oscharko-dev/keiko-contracts/runtime/gateway";
const voiceCapabilityCache = new WeakMap<
  ConfiguredCapabilitySource,
  Map<string, VoiceCapabilityResolution>
>();

export interface ModelSelectionQuery {
  readonly kind: ModelKind;
  readonly toolCalling?: boolean | undefined;
  readonly structuredOutput?: boolean | undefined;
  readonly minContextWindow?: number | undefined;
  // Issue #810: require image-input (multimodal) capability. When true, only configured
  // models that advertise supportsImageInput === true are eligible.
  readonly supportsImageInput?: boolean | undefined;
}

export interface ConfiguredCapabilityProvider {
  readonly modelId: string;
}

export interface ConfiguredCapabilitySource {
  readonly modelsMissingCredentials?: readonly string[];
  readonly providers: readonly ConfiguredCapabilityProvider[];
  readonly capabilities?: readonly ModelCapability[] | undefined;
  readonly retrieval?: RetrievalModelsConfig | undefined;
}

export interface SafeModelCapability extends Omit<ModelCapability, "tokenAccounting"> {
  readonly tokenAccounting?: Omit<ModelTokenAccounting, "counterId"> | undefined;
}

export interface ResolveCodingSafeSidecarGatewayProfileOptions {
  readonly deploymentPolicyDisabled?: boolean | undefined;
  readonly modelSource?: CodingWorkbenchModelSource | undefined;
  /**
   * F-01: the last live-probe outcome for this gateway, which only the caller holding the server's
   * probe record can know. This resolver reads configuration alone, so an omitted value stays
   * `unverified` — the fail-closed state — and never implies a healthy provider.
   */
  readonly gatewayVerification?: GatewayVerificationState | undefined;
  /** Concrete provider model selected for this run. Omitted keeps deterministic default election. */
  readonly modelId?: string | undefined;
  /**
   * The instant the model's tool-calling proof is judged at. An admitted run passes its admission
   * (capability issuance) so a proof that ages out mid-run does not strand it (F73); omitted means
   * now, which is what every new run is held to.
   */
  readonly verificationAtMs?: number | undefined;
}

function matches(capability: ModelCapability, query: ModelSelectionQuery): boolean {
  if (capability.kind !== query.kind) {
    return false;
  }
  if (query.toolCalling === true && !hasCurrentToolCallingVerification(capability)) {
    return false;
  }
  if (query.structuredOutput === true && !capability.structuredOutput) {
    return false;
  }
  if (query.supportsImageInput === true && !capability.supportsImageInput) {
    return false;
  }
  if (query.minContextWindow !== undefined && capability.contextWindow < query.minContextWindow) {
    return false;
  }
  return true;
}

export function hasCurrentToolCallingVerification(capability: ModelCapability): boolean {
  return (
    capability.toolCalling && isToolCallingVerificationFresh(capability.toolCallingVerification)
  );
}

export function assertConfiguredModel(config: ConfiguredCapabilitySource, modelId: string): void {
  if (!config.providers.some((provider) => provider.modelId === modelId)) {
    throw new ConfigInvalidError(`model '${modelId}' is not configured as a provider`);
  }
}

function defaultCapabilityForConfiguredModel(
  config: ConfiguredCapabilitySource,
  modelId: string,
): ModelCapability | undefined {
  if (!config.providers.some((provider) => provider.modelId === modelId)) {
    return undefined;
  }
  return isLikelyEmbeddingModelId(modelId)
    ? createDefaultEmbeddingCapability(modelId)
    : assumedChatCapability(modelId);
}

export function findConfiguredCapability(
  config: ConfiguredCapabilitySource,
  modelId: string,
): ModelCapability | undefined {
  return (
    config.capabilities?.find((capability) => capability.id === modelId) ??
    listCapabilities().find((capability) => capability.id === modelId) ??
    defaultCapabilityForConfiguredModel(config, modelId)
  );
}

export function listConfiguredCapabilities(
  config: ConfiguredCapabilitySource,
): readonly ModelCapability[] {
  return config.providers
    .map((provider) => findConfiguredCapability(config, provider.modelId))
    .filter((capability): capability is ModelCapability => capability !== undefined);
}

function projectSafeTokenAccounting(
  tokenAccounting: ModelTokenAccounting,
): Omit<ModelTokenAccounting, "counterId"> {
  return {
    source: tokenAccounting.source,
    scaleMilli: tokenAccounting.scaleMilli,
    ...(tokenAccounting.offsetTokens === undefined
      ? {}
      : { offsetTokens: tokenAccounting.offsetTokens }),
  };
}

export function projectSafeCapabilities(
  capabilities: readonly ModelCapability[],
): readonly SafeModelCapability[] {
  return capabilities.map((capability) => {
    const { tokenAccounting, ...rest } = capability;
    return tokenAccounting === undefined
      ? rest
      : { ...rest, tokenAccounting: projectSafeTokenAccounting(tokenAccounting) };
  });
}

export function listSafeConfiguredCapabilities(
  config: ConfiguredCapabilitySource,
): readonly SafeModelCapability[] {
  return projectSafeCapabilities(listConfiguredCapabilities(config));
}

// Chat selection shares the conversation-default preference (keiko-contracts
// `conversationDefaultRank`), so a background caller — commit drafts, PR descriptions, the
// context-profile default — can never elect what the chat picker would refuse: a mode-less OCR,
// speech, reranking or guard engine that answered one warm probe. The rank is a PREFERENCE tier
// ahead of cost and configured order, never an eligibility gate: a gateway whose only chat-listed
// model is special-purpose still resolves to it. Every other kind has no such ranking.
function selectionTier(capability: ModelCapability, query: ModelSelectionQuery): number {
  return query.kind === "chat" ? conversationDefaultRank(capability) : 0;
}

function outranksForSelection(
  candidate: ModelCapability,
  best: ModelCapability,
  query: ModelSelectionQuery,
): boolean {
  const tierDelta = selectionTier(candidate, query) - selectionTier(best, query);
  if (tierDelta !== 0) return tierDelta < 0;
  return COST_RANK[candidate.costClass] < COST_RANK[best.costClass];
}

function centralEmbeddingUnavailable(config: ConfiguredCapabilitySource): boolean {
  const selected = config.retrieval?.embeddingModelId;
  return selected !== undefined && config.modelsMissingCredentials?.includes(selected) === true;
}

export function selectConfiguredModel(
  config: ConfiguredCapabilitySource,
  query: ModelSelectionQuery,
): string | undefined {
  if (query.kind === "embedding" && centralEmbeddingUnavailable(config)) return undefined;
  const central = centralEmbeddingCapability(config, query);
  if (central !== undefined) return central.id;
  let best: ModelCapability | undefined;
  for (const capability of listConfiguredCapabilities(config)) {
    if (!matches(capability, query)) {
      continue;
    }
    if (best === undefined || outranksForSelection(capability, best, query)) {
      best = capability;
    }
  }
  return best?.id;
}

// An explicitly configured central embedding model (#4821) wins every embedding selection it
// satisfies; an id that is not an embedding model, or fails the query, falls back to the ranked
// choice, so a chat model is never bound as the embedding model.
function centralEmbeddingCapability(
  config: ConfiguredCapabilitySource,
  query: ModelSelectionQuery,
): ModelCapability | undefined {
  const centralId = config.retrieval?.embeddingModelId;
  if (query.kind !== "embedding" || centralId === undefined) return undefined;
  return listConfiguredCapabilities(config).find(
    (capability) => capability.id === centralId && matches(capability, query),
  );
}

function codingSidecarUnavailable(
  reason: CodingWorkbenchSidecarGatewayUnavailableReason,
): CodingWorkbenchSidecarGatewayResult {
  return { status: "unavailable", reason };
}

// A coding run needs a PROVEN window. An assumed window is planned with the default geometry for
// conversations, but the Workbench reads the stored window — the placeholder, or the floor the
// long-context proof raised it to — so an undeclared model is verified before a run relies on it
// (PR #3678 review).
function provenWindowCapability(capability: ModelCapability): ModelCapability {
  if (capability.contextWindowAssumed !== true) return capability;
  const { contextWindowAssumed: _assumed, ...proven } = capability;
  return proven;
}

// Lab ledger F2 (#3873): the profile used to be hard-coded as non-streaming, so the sidecar buffered
// the whole answer even from a provider that streams and the Workbench showed only "Working" until
// it existed. It streams wherever the model's capability streams, unless the operator switched coding
// streaming off (owner decision 2026-10-06: on by default, opt-out only).
function codingSidecarStreams(config: GatewayConfig, capability: ModelCapability): boolean {
  return capability.streaming && config.codingStreaming !== "off";
}

/**
 * The output allowance a coding turn reserves when the provider declares no output limit (#3873,
 * F17). The shared chat profile reserves 8k of a 128k window, and Gemma 4 31B with reasoning
 * enabled spent exactly that on reasoning before its tool call, three turns in a row; a coding turn
 * reasons about files and tool results, so its reserve starts at four times the chat reserve (owner decision 2026-11-24: 32k).
 */
export const CODING_OUTPUT_RESERVE_TOKENS = 32_768;

// A reserve never takes more than this fraction of the window: the rest stays prompt input, the
// same bound the shared profile applies to an undeclared reserve (`undeclaredOutputReserveTokens`).
const CODING_OUTPUT_RESERVE_WINDOW_FRACTION = 4;

/**
 * The output allowance of a coding turn (`runMetadata.maxOutputTokens`), from which the sidecar
 * derives the `maxOutputTokens` it sends (`admittedOutputTokens`) and OpenCode its context
 * geometry. Where the provider declared its output limit (discovery's `max_output_tokens`, kept on
 * `capability.maxOutputTokens`), that limit is the allowance; where it declared none, the coding
 * reserve above, never below the shared chat profile's own reserve — for a model whose transport
 * streams. A model that does not stream keeps the shared reserve (#3873 review): its attempt is one
 * whole-body read under the buffered attempt bound, and
 * at self-hosted throughput (about 20 tokens/s) the larger reserve would outlive that bound, so a
 * runaway turn would end as a provider timeout — counted by the breaker, retried unchanged and
 * never repaired — instead of an exhausted answer the gateway steers a repair for. Either is bounded
 * to a quarter of the model's window so a prompt keeps three quarters of it, and the sidecar's
 * admission arithmetic (`admissiblePromptTokens`, `admittedOutputTokens`) shrinks it further.
 */
// A provider-DECLARED limit is used as declared on every route (#3873 review, accepted case): the
// operator states it in the LiteLLM model info, and the troubleshooting entry tells them to declare a
// non-streaming route's limit only as high as one whole-body attempt can produce.
export function codingOutputReserveTokens(
  capability: Pick<ModelCapability, "maxOutputTokens">,
  profile: Pick<ContextProfile, "maxInputTokens" | "reservedOutputTokens">,
  streams = true,
): number {
  const undeclaredReserve = streams
    ? Math.max(profile.reservedOutputTokens, CODING_OUTPUT_RESERVE_TOKENS)
    : profile.reservedOutputTokens;
  const preferred = capability.maxOutputTokens > 0 ? capability.maxOutputTokens : undeclaredReserve;
  const windowBound = Math.floor(profile.maxInputTokens / CODING_OUTPUT_RESERVE_WINDOW_FRACTION);
  return Math.max(1, Math.min(preferred, windowBound));
}

/** The sidecar gateway's raw request-body ceiling for one coding model call (4 MiB). */
export const CODING_SIDECAR_MAX_REQUEST_BYTES = 4 * 1_048_576;

function codingSidecarProjection(
  capability: ModelCapability,
  verification: GatewayVerificationState,
  supportsStreaming: boolean,
  config: GatewayConfig,
  provider: ModelProviderConfig,
): CodingWorkbenchSidecarGatewayProjection {
  const contextProfile = deriveContextProfileFromCapability(provenWindowCapability(capability));
  return {
    status: "available",
    profileId: "coding-safe-openai-compatible",
    modelAlias: capability.id,
    localEndpointPath: "/api/coding-sidecar/gateway",
    supportsStreaming,
    supportsToolCalling: true,
    runMetadata: {
      ...(provider.reasoningContinuation === undefined
        ? {}
        : { reasoningContinuation: provider.reasoningContinuation }),
      ...(reasoningContinuationRouteDigest(config, capability.id) === undefined
        ? {}
        : { continuationRouteDigest: reasoningContinuationRouteDigest(config, capability.id) }),
      maxPromptTokens: contextProfile.maxInputTokens,
      ...(contextProfile.inputTokenLimit === undefined
        ? {}
        : { inputTokenLimit: contextProfile.inputTokenLimit }),
      // The transport, not the sidecar's own streaming: a buffered call to a streaming-capable model
      // still reads the provider's stream under the silence floor (`readsOverStream`), so only a
      // capability that does not stream meets the whole-body attempt bound (#3873 review).
      maxOutputTokens: codingOutputReserveTokens(capability, contextProfile, capability.streaming),
      // OpenCode records multiple assistant/tool messages per user turn. The raw 4 MiB body cap
      // remains the hard memory bound, while 5,000 (owner decision 2026-11-24) lets a long run keep
      // its history until native compaction runs, never ending on an unrelated record-count rejection.
      maxInputMessages: 5_000,
      // The wire envelope includes JSON-escaped tool transcripts and schemas. A 64 KB cap
      // rejected ordinary coding context long before the separate prompt-token ceiling, and a
      // 1 MiB cap still bound the native runtime's own context window to 40,960 input tokens at
      // the conservative 24 escape-dense bytes per token (#3897 lab: OpenCode was told a 57k
      // window against a 131k model). Four MiB keeps the model window the binding limit for
      // every declared window up to 128k input tokens while remaining the hard memory bound.
      maxRequestBytes: CODING_SIDECAR_MAX_REQUEST_BYTES,
      // Present only for a model whose configuration declares image input; absence is text only.
      ...(capability.supportsImageInput ? { supportsImageInput: true } : {}),
      // Present only for a model whose PDF document input is declared or probed; absence is none.
      ...(capability.supportsDocumentInput ? { supportsDocumentInput: true } : {}),
    },
    verification,
  };
}

function eligibleAt(capability: ModelCapability, nowMs: number): boolean {
  return codingWorkbenchModelEligibility(capability, { nowMs }) === "eligible";
}

function selectCodingSafeSidecarCapability(
  config: ConfiguredCapabilitySource,
  modelId: string | undefined,
  nowMs: number,
): ModelCapability | undefined {
  if (modelId !== undefined) {
    const selected = listConfiguredCapabilities(config).find((item) => item.id === modelId);
    return selected !== undefined && eligibleAt(selected, nowMs) ? selected : undefined;
  }
  let best: ModelCapability | undefined;
  for (const capability of listConfiguredCapabilities(config)) {
    if (!eligibleAt(capability, nowMs)) {
      continue;
    }
    if (best === undefined || COST_RANK[capability.costClass] < COST_RANK[best.costClass]) {
      best = capability;
    }
  }
  return best;
}

function providerFor(config: GatewayConfig, modelId: string): ModelProviderConfig | undefined {
  return config.providers.find((provider) => provider.modelId === modelId);
}

function hasCredential(provider: ModelProviderConfig): boolean {
  return provider.baseUrl.trim().length > 0 && provider.apiKey.trim().length > 0;
}

function toolCheckNeverConcluded(capability: ModelCapability): boolean {
  return (
    capability.kind === "chat" &&
    !capability.toolCalling &&
    capability.toolCallingVerification?.status !== "unsupported"
  );
}

// Release-audit F-01: the reason is computed over the CHAT capabilities only. Non-chat
// capabilities (embeddings, speech) never call tools, so quantifying over every configured
// capability blamed "no-tool-calling" for a config whose chat model plainly has tool calling —
// contradicting the per-model capability truth other surfaces (Settings → Models) render from
// the same configuration.
function unavailableReasonForSidecarConfig(
  config: GatewayConfig,
  modelId: string | undefined,
  nowMs: number,
): CodingWorkbenchSidecarGatewayUnavailableReason {
  const capabilities = listConfiguredCapabilities(config);
  // F73: a coding model whose only gap is an aged-out tool-calling proof is named for that, never
  // "non-coding-capable"; the operator's remedy is a new probe, not a different model.
  const targeted =
    modelId === undefined ? capabilities : capabilities.filter((item) => item.id === modelId);
  // Not checked must never read as cannot: a chat model nobody refuted waits for its check, also
  // when the tool flag is still off because the check never concluded.
  if (
    targeted.some(
      (capability) =>
        codingWorkbenchModelEligibility(capability, { nowMs }) === "tool-calling-unverified" ||
        toolCheckNeverConcluded(capability),
    )
  ) {
    return "tool-calling-unverified";
  }
  const chatCapabilities = capabilities.filter((capability) => capability.kind === "chat");
  if (chatCapabilities.some((capability) => capability.toolCalling)) {
    return "non-coding-capable";
  }
  if (capabilities.length === 0) {
    return "missing-provider";
  }
  if (chatCapabilities.length === 0) {
    return "non-chat";
  }
  // No chat capability can call tools past this point, so the tool-calling gap is the reason.
  return "no-tool-calling";
}

// The instant a model's tool-calling proof is judged at: an admitted run's admission, else now.
function verificationInstant(options: ResolveCodingSafeSidecarGatewayProfileOptions): number {
  return options.verificationAtMs ?? Date.now();
}

export function resolveCodingSafeSidecarGatewayProfile(
  config: GatewayConfig | undefined,
  options: ResolveCodingSafeSidecarGatewayProfileOptions = {},
): CodingWorkbenchSidecarGatewayResult {
  if (options.deploymentPolicyDisabled === true) {
    return codingSidecarUnavailable("deployment-policy-disabled");
  }
  if (options.modelSource === "chatgpt-codex-subscription-profile") {
    return codingSidecarUnavailable("subscription-source");
  }
  if (config === undefined || config.providers.length === 0) {
    return codingSidecarUnavailable("missing-config");
  }
  const verificationAtMs = verificationInstant(options);
  const selected = selectCodingSafeSidecarCapability(config, options.modelId, verificationAtMs);
  if (selected === undefined) {
    return codingSidecarUnavailable(
      unavailableReasonForSidecarConfig(config, options.modelId, verificationAtMs),
    );
  }
  const provider = providerFor(config, selected.id);
  if (provider === undefined) {
    return codingSidecarUnavailable("missing-provider");
  }
  if (!hasCredential(provider)) {
    return codingSidecarUnavailable("missing-credentials");
  }
  return codingSidecarProjection(
    selected,
    options.gatewayVerification ?? UNVERIFIED_GATEWAY,
    codingSidecarStreams(config, selected),
    config,
    provider,
  );
}

// Completion-oriented model selection (Issue #1210, ADR-0042 D5). Resolves the configured
// capabilities and applies the infilling-aware decision tree (as-you-type → manual → deterministic)
// from `selectCompletionModelFromCapabilities`. Only configured providers are eligible, so a
// capability that names no provider can never be elected. The result is content-free.
export function selectCompletionModel(
  config: GatewayConfig,
  options: CompletionSelectionOptions = {},
): CompletionModelSelection {
  return selectCompletionModelFromCapabilities(listConfiguredCapabilities(config), options);
}

function voiceResolutionCacheKey(options: VoiceResolutionOptions): string {
  const unreachable = options.unreachableProviderIds;
  const unreachableKey =
    unreachable === undefined ? "" : [...unreachable].sort((a, b) => a.localeCompare(b)).join("\0");
  return `${options.policyDisabled === true ? "1" : "0"}:${unreachableKey}`;
}

function effectiveConfiguredVoiceCapability(capability: ModelCapability): ModelCapability {
  return modelSupportsRealtimeVoice(capability) && !isCompleteRealtimeVoiceCapability(capability)
    ? { ...capability, supportsRealtimeVoice: false }
    : capability;
}

// Voice-capability resolution (Issue #493, ADR-0100 D1/D2). Resolves the configured capabilities
// and applies the voice profile ladder. Only configured providers are eligible, so a voice
// capability that names no provider can never be elected — the same fail-closed rule as completion
// selection. The result is content-free and safe to serialise to the browser (AC4/AC5).
export function resolveVoiceCapability(
  config: ConfiguredCapabilitySource,
  options: VoiceResolutionOptions = {},
): VoiceCapabilityResolution {
  const key = voiceResolutionCacheKey(options);
  let byOptions = voiceCapabilityCache.get(config);
  if (byOptions === undefined) {
    byOptions = new Map();
    voiceCapabilityCache.set(config, byOptions);
  }
  const cached = byOptions.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const resolved = resolveVoiceCapabilityFromCapabilities(
    listConfiguredCapabilities(config).map(effectiveConfiguredVoiceCapability),
    options,
  );
  byOptions.set(key, resolved);
  return resolved;
}

// Speech-to-text model selection (Issue #494, ADR-0100 D2/D4). Returns the configured voice
// provider that advertises speech-to-text (dictation), cheapest-first by cost class, or undefined
// when none is configured. Only configured providers are eligible — the same fail-closed rule as
// `selectConfiguredModel` — so a voice capability that names no provider can never be elected, and a
// no-voice deployment yields undefined (the BFF dictation route then answers voice-unavailable, AC1).
export function selectSpeechToTextModel(config: ConfiguredCapabilitySource): string | undefined {
  return selectSpeechInputCapability(listConfiguredCapabilities(config))?.id;
}

// Realtime-voice model selection (Issue #497, ADR-0100 D3, ADR-0101). Returns the configured voice
// provider that advertises complete Realtime WebRTC input/VAD/transcription, cheapest-first by cost
// class, or undefined when none is configured. Only configured providers are eligible — the same
// fail-closed rule as `selectSpeechToTextModel` — so a voice capability that names no provider can
// never be elected, and a no-voice / STT-only deployment yields undefined (the BFF realtime route
// then answers voice-unavailable and the WebSocket control upgrade stays hard-rejected, AC1/AC3).
export function selectRealtimeVoiceModel(config: ConfiguredCapabilitySource): string | undefined {
  return selectRealtimeVoiceCapability(listConfiguredCapabilities(config))?.id;
}

// Speech-output model selection (Issue #1557, ADR-0094 D6). Returns the configured voice provider
// that advertises speech output (synthesis / playback), cheapest-first by cost class, or undefined
// when none is configured. Only configured providers are eligible — the same fail-closed rule as
// `selectSpeechToTextModel` — so a no-voice / STT-only deployment yields undefined.
export function selectSpeechOutputModel(config: ConfiguredCapabilitySource): string | undefined {
  return selectSpeechOutputCapability(listConfiguredCapabilities(config))?.id;
}

// The persona → voice-id resolution for one configured voice provider, or undefined when the
// provider does not map the persona. Reads the credential-tier `voiceProfiles` (Issue #1557).
function voiceIdForPersona(
  config: GatewayConfig,
  modelId: string,
  persona: VoicePersona,
): string | undefined {
  const provider = config.providers.find((candidate) => candidate.modelId === modelId);
  return provider?.voiceProfiles?.find((profile) => profile.persona === persona)?.voiceId;
}

// Server-side persona → voice-id resolver (Issue #1557, ADR-0094 D6) — the seam Issue #1558 consumes.
// Among configured synthesis providers whose capability advertises speech output and whose
// `voiceProfiles` maps `persona`, returns the cheapest-first `{ modelId, voiceId }`, or undefined.
// The returned `voiceId` is provider-sensitive, so this STAYS server-side and is never a BFF body.
export function selectVoicePersonaVoice(
  config: GatewayConfig,
  persona: VoicePersona,
): { readonly modelId: string; readonly voiceId: string } | undefined {
  let best: { readonly capability: ModelCapability; readonly voiceId: string } | undefined;
  for (const capability of listConfiguredCapabilities(config)) {
    if (!modelSupportsSpeechOutput(capability)) {
      continue;
    }
    const voiceId = voiceIdForPersona(config, capability.id, persona);
    if (voiceId === undefined) {
      continue;
    }
    if (
      best === undefined ||
      COST_RANK[capability.costClass] < COST_RANK[best.capability.costClass]
    ) {
      best = { capability, voiceId };
    }
  }
  return best === undefined ? undefined : { modelId: best.capability.id, voiceId: best.voiceId };
}
