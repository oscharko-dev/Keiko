import type { GatewayToolAdvertisement } from "./governed-tool-bridge.js";
import type { BoundToolInvocation } from "./governed-tool-lifecycle.js";
// Gateway-layer WIRE contract types: model identity, request/response shapes, streaming envelope,
// and tool-call normalisation. Credential-bearing or runtime-port shapes (ModelProviderConfig,
// GatewayConfig, CircuitBreakerConfig, ProviderAdapter, Clock, CircuitBreakerStatus) STAY in
// packages/keiko-model-gateway/src/types.ts so contracts never carries an apiKey-shaped surface. No runtime code lives
// here. `readonly` everywhere; optional props are `| undefined` because exactOptionalPropertyTypes
// is on.

// Bumped to 2 by issue #143 (Epic #142 Conversation Center): ModelCapability now carries
// supportsImageInput / supportsDocumentInput / workflowEligible. Bumped to 3 by issue #493
// (Epic #491 Voice Digital Twin): ModelKind gained the "voice" member — a STRUCTURAL change
// that adds a new literal discriminant. A structural break adds a new literal member (and bumps
// this constant); additive OPTIONAL flags (Epic #761 determinism, Issue #1210 infilling, the
// #493 voice sub-capability flags and #3182 transient conversation readiness) never bump it.
export const CONVERSATION_CAPABILITY_CONTRACT_VERSION = 3 as const;

// ─── Modality discriminant ────────────────────────────────────────────────────

// "voice" (Issue #493, ADR-0100 D5) is the modality discriminant for speech-to-text,
// speech-output, and realtime-speech endpoints (the Voice Digital Twin). It is deliberately a
// distinct kind, NOT a flag on "chat", so a transcription/realtime endpoint can never be elected
// for chat completion, is never conversation-eligible, and is filtered out of the chat smoke-test
// loop by construction. The voice sub-capabilities (speech input/output/realtime) are refined by
// the additive optional flags below.
export type ModelKind = "chat" | "embedding" | "ocr-vision" | "voice";

export type CostClass = "low" | "medium" | "high";

export type ModelReasoningEffort = "minimal" | "low" | "medium" | "high" | "xhigh";

// `#__PURE__` lets a bundler drop the freeze call where nothing reads the list: without it the
// browser's first-load chunk, which reaches this module for other exports, kept the dead call
// (PR #3625, measured against the first-load ceiling).
export const MODEL_REASONING_EFFORTS: readonly ModelReasoningEffort[] = /*#__PURE__*/ Object.freeze(
  ["minimal", "low", "medium", "high", "xhigh"] as const,
);

export const MODEL_COST_RANK: Readonly<Record<CostClass, number>> = Object.freeze({
  low: 0,
  medium: 1,
  high: 2,
});

export type LatencyClass = "fast" | "standard" | "slow";

/**
 * Content-free proof that a configured deployment accepted Keiko's forced tool-call probe.
 * The fingerprint binds the observation to the deployment's request-shaping configuration, so a
 * copied capability record cannot enable tools after its endpoint or protocol changes.
 */
export interface ToolCallingVerification {
  readonly status: "verified" | "unsupported" | "unverified";
  readonly checkedAt: string;
  readonly probe: "gateway-tool-calling-v1";
  readonly configurationFingerprint: string;
}

/** A forced tool-call proof expires unless the deployment is probed again. */
export const TOOL_CALLING_VERIFICATION_MAX_AGE_MS = 24 * 60 * 60 * 1_000;

/**
 * Returns whether the proof itself is current. Callers that know the provider must additionally
 * compare its configuration fingerprint before relying on the capability.
 *
 * The instant is an object, never a bare number: a rule with an optional numeric trailing parameter
 * that is handed point-free to `Array.filter` or `Array.map` receives each element's index as that
 * instant. Coding run 25 (2026-09-11) found the Coding Workbench judging every model as of the
 * epoch that way and offering none (F76); an object parameter makes such a call a type error.
 */
export function isToolCallingVerificationFresh(
  verification: ToolCallingVerification | undefined,
  at?: { readonly nowMs: number },
): boolean {
  if (verification?.status !== "verified") return false;
  const checkedAt = Date.parse(verification.checkedAt);
  const ageMs = (at?.nowMs ?? Date.now()) - checkedAt;
  return Number.isFinite(checkedAt) && ageMs >= 0 && ageMs <= TOOL_CALLING_VERIFICATION_MAX_AGE_MS;
}

export type ModelTokenAccountingSource = "calibrated";

export interface ModelTokenAccounting {
  readonly source: ModelTokenAccountingSource;
  readonly counterId: string;
  // 1000 == 1.0x the deterministic fallback estimate. Integer-only for stable JSON configs.
  readonly scaleMilli: number;
  readonly offsetTokens?: number | undefined;
}

// ─── Infilling (fill-in-the-middle) alignment posture (Issue #1210, ADR-0042 D5) ───
// Editor inline completion is an infilling task: the cursor almost always has code after it, so a
// prefix-only model duplicates code and breaks closing context (Bavarian et al. 2022,
// arXiv:2207.14255). A model that advertises suffix-aware completion declares HOW its infilling
// endpoint is trained, because the choice carries a security consequence, not only a quality one:
//   - "base"       — a raw base-model FIM endpoint. Fast and capable, but re-opens a documented
//                    prompt-injection surface (SAL benchmark: base-FIM attack-success-rate ≈99% vs
//                    ≈13.8% for instruct/edit-tuned infilling). NEVER elected for editor ghost text.
//   - "instruct"   — an aligned/instruct infilling variant.
//   - "edit-tuned" — a search-and-replace / edit-tuned infilling variant.
// Only "instruct" and "edit-tuned" are eligible for governed editor completion. An undeclared
// alignment is treated as unsafe (fail-closed) by the predicates below.
export type InfillingAlignment = "base" | "instruct" | "edit-tuned";

export const INFILLING_ALIGNMENTS: readonly InfillingAlignment[] = [
  "base",
  "instruct",
  "edit-tuned",
] as const;

// ─── Voice provider locality (Issue #493, ADR-0100 D7) ─────────────────────────
// Where a configured voice provider runs. Provider-neutral: the locality is declared explicitly
// per capability, never inferred from an endpoint URL, environment name, or package availability
// (the epic invariant). Azure Foundry is ONE valid provider, never a required destination.
//   - "azure-foundry"   — an Azure AI Foundry / Azure OpenAI voice deployment (e.g. the existing
//                         `keiko-stt` STT deployment, development / academic profiles).
//   - "customer-hosted" — a customer-operated voice endpoint inside a controlled network, which
//                         may be a private/RFC-1918 host (regulated bank/insurance professional
//                         deployments). Private hosts are first-class.
//   - "local-only"      — a voice endpoint that never leaves the Keiko host (loopback / on-device).
// A gateway can disclose a voice model's role without disclosing where it routes requests.
// Keep that state explicit instead of guessing Azure or customer residency from its URL.
export type VoiceProviderLocality =
  "azure-foundry" | "customer-hosted" | "local-only" | "gateway-managed";

export const VOICE_PROVIDER_LOCALITIES: readonly VoiceProviderLocality[] = [
  "azure-foundry",
  "customer-hosted",
  "local-only",
  "gateway-managed",
] as const;

// ─── Provider endpoint protocol (wire-value unions, #3037 follow-up) ───────────
// How a provider endpoint speaks: the OpenAI-compatible path shape (LiteLLM, OpenAI, most
// gateways) or the Azure deployment-path shape (which additionally requires an apiVersion).
// These literals live in the contract seam so the UI upload parser, the server setup route, and
// the model gateway validate against ONE source. The value arrays derive from Record<Union, true>
// tables: adding a union member without registering its value — or a value without its member —
// fails to compile in both directions.
export type ProviderEndpointStyle = "openai-compatible" | "azure-openai-deployment";
export type RealtimeAuthMode = "api-key" | "ephemeral-session";

const PROVIDER_ENDPOINT_STYLE_TABLE: Record<ProviderEndpointStyle, true> = {
  "openai-compatible": true,
  "azure-openai-deployment": true,
};
export const PROVIDER_ENDPOINT_STYLES = Object.keys(
  PROVIDER_ENDPOINT_STYLE_TABLE,
) as readonly ProviderEndpointStyle[];

const REALTIME_AUTH_MODE_TABLE: Record<RealtimeAuthMode, true> = {
  "api-key": true,
  "ephemeral-session": true,
};
export const REALTIME_AUTH_MODES = Object.keys(
  REALTIME_AUTH_MODE_TABLE,
) as readonly RealtimeAuthMode[];

// ─── Product voice persona (Issue #1557, Epic #1556, ADR-0094 D1) ──────────────
// A `VoicePersona` is a PRODUCT-level voice identity the operator offers to the end user — "what
// the assistant sounds like." It is deliberately distinct from `VoiceProfile` (the capability
// DEGRADATION ladder, "how much voice the deployment can do"): the two are orthogonal axes and must
// never collide. Personas are OUTPUT voices, so an STT-only deployment offers none. The persona →
// provider-voice-id MAPPING is provider-sensitive and lives on the credential tier
// (`ModelProviderConfig.voiceProfiles` in keiko-model-gateway) — it never crosses to contracts; only
// the content-free persona enum below does (ADR-0094 D2).
export type VoicePersona = "male" | "female" | "neutral";

// Canonical, ordered tuple of personas. Derivation of `supportedVoicePersonas` and aggregation of
// `availableVoicePersonas` both sort against this order so the wire surface is deterministic.
export const VOICE_PERSONAS: readonly VoicePersona[] = ["male", "female", "neutral"] as const;

// ─── Capability registry entry ────────────────────────────────────────────────

export interface ModelCapability {
  readonly id: string;
  readonly kind: ModelKind;
  /**
   * Transient server observation that this configured chat model passed a basic-chat probe for the
   * current runtime configuration generation. This is never persisted as provider capability
   * metadata. Tri-state on the wire: `true`/`false` only when a current-generation observation
   * exists; ABSENT when the model was never probed since the configuration was (re)loaded, or its
   * basic-chat check only timed out or met a transient overload. This presentation keeps explicit
   * retry reachable and never grants inference without a successful server-owned check. A
   * consumer must not collapse "unknown" into "not ready" — that turned every process restart
   * into a dead model picker until a manual probe (customer field incident, 0.3.11).
   */
  readonly conversationReady?: boolean | undefined;
  /**
   * Transient server observation, never persisted: this chat model's forced tool-call proof lapsed
   * or was withdrawn (for example because the gateway re-pointed the alias) and the server's own
   * automatic verification of it is still open: queued, running, or retrying after an inconclusive
   * attempt. It is what lets the Coding Workbench keep a human choice pending instead of replacing
   * it (`isCodingWorkbenchProofRenewing`). Absent when no renewal is open, which includes a refuted
   * proof, a verification that gave up, and a model the server never renews (#3905).
   */
  readonly toolCallingRenewalPending?: true | undefined;
  /**
   * Transient server observation, never persisted: a basic-chat check of this model is running now,
   * for example the one a person's first explicit pick of it started (#4351). It lets the picker say
   * that the model is being checked. Absent when no check of it runs.
   */
  readonly conversationCheckPending?: true | undefined;
  /**
   * Transient server observation, never persisted and never configuration: this deployment rejected a
   * tool-turn continuation for want of the previous assistant reasoning and accepted it restored, so
   * Keiko returns that reasoning on tool turns from then on (#4351). It lives and dies with the
   * configuration generation; Settings shows it so an operator can see what Keiko learned. Absent
   * when nothing was detected.
   */
  readonly reasoningOnToolTurns?: "detected" | undefined;
  /** Observed repository-citation behavior; absent means unknown and grants no execution authority. */
  readonly citationBehaviour?: "cites" | "cites-after-repair" | "never" | undefined;
  /**
   * Whether the provider's discovery metadata explicitly declared a chat-compatible mode for this
   * model (e.g. a LiteLLM `/model/info` `mode` of "chat" / "completion" / "responses"). Absent
   * when discovery declared no mode either way — such models stay conversation-eligible but rank
   * behind mode-declared ones as the DEFAULT conversation model (`conversationDefaultRank`),
   * because a mode-less entry may be a special-purpose engine (customer field incident: an OCR
   * model first in the configured list captured the default for every new chat). Additive
   * optional flag — no contract version bump.
   */
  readonly chatModeDeclared?: boolean | undefined;
  readonly contextWindow: number;
  /** Optional independent provider-declared prompt-input ceiling, distinct from the total window. */
  readonly maxInputTokens?: number | undefined;
  /**
   * `true` when neither the gateway nor the operator declared this chat model's context window
   * and Keiko has not measured it yet: `contextWindow` then holds the conservative setup
   * placeholder, which only gates surfaces that need a PROVEN window (the Coding Workbench).
   * Conversation budgeting plans such a model with the default geometry instead and adopts the
   * window the provider reports on its first overflow (customer report on 1.1.13: a LiteLLM
   * `hosted_vllm` model was planned as a 4,096-token model and every grounded question failed).
   * Preserved only when `true`; absent means the window was declared or verified.
   */
  readonly contextWindowAssumed?: boolean | undefined;
  /**
   * `true` when `contextWindow` is the window the provider stated itself (an overflow answer or the
   * window probe) rather than a declaration. Keiko asks such a deployment again once per process
   * when a conversation first shows it, so a later redeploy with a LARGER window is noticed too —
   * an overflow only ever teaches a smaller one. Preserved only when `true`.
   */
  readonly contextWindowReported?: boolean | undefined;
  readonly maxOutputTokens: number;
  readonly toolCalling: boolean;
  /**
   * Durable, content-free provenance for `toolCalling`. A consumer must treat a missing, stale,
   * unverified, or unsupported record as `toolCalling: false`.
   */
  readonly toolCallingVerification?: ToolCallingVerification | undefined;
  readonly structuredOutput: boolean;
  readonly streaming: boolean;
  // Conversation Center modality flags (Issue #143 / Epic #142). Conservative
  // defaults: unknown discovered chat models are text-only and not workflow-eligible.
  // Image and document INPUT support; workflow eligibility MUST be false for non-chat
  // kinds (the parser in keiko-model-gateway/src/config.ts enforces this).
  readonly supportsImageInput: boolean;
  readonly supportsDocumentInput: boolean;
  readonly workflowEligible: boolean;
  readonly costClass: CostClass;
  readonly latencyClass: LatencyClass;
  readonly throughputHint: string;
  readonly preferredUseCases: readonly string[];
  readonly knownLimitations: readonly string[];
  /**
   * Optional content-free token accounting metadata for prompt budgeting. Calibrated counters are
   * deterministic local adjustments over Keiko's fallback estimate; tokenizer dependencies remain
   * out of the wire contract and must be governed separately before an exact source is advertised.
   */
  readonly tokenAccounting?: ModelTokenAccounting | undefined;
  /** Whether the model supports a `seed` parameter for deterministic sampling (Epic #761). */
  readonly supportsSeeding?: boolean | undefined;
  /** Whether the model supports a `responseFormat` parameter for JSON output (Epic #761). */
  readonly supportsResponseFormat?: boolean | undefined;
  /** Provider-declared reasoning levels. Absent or empty means the model exposes no user choice. */
  readonly reasoningEfforts?: readonly ModelReasoningEffort[] | undefined;
  /**
   * Whether the model supports suffix-aware (fill-in-the-middle / FIM) completion (Issue #1210).
   * Required for Keiko editor inline completion; a prefix-only model is a documented anti-pattern
   * for in-editor ghost text. Only meaningful for `kind: "chat"` models.
   */
  readonly supportsInfilling?: boolean | undefined;
  /**
   * Alignment posture of the model's infilling endpoint (Issue #1210). Only meaningful when
   * `supportsInfilling` is true. Editor ghost text requires an aligned ("instruct") or edit-tuned
   * ("edit-tuned") variant; a raw "base" FIM endpoint — or an undeclared alignment — is rejected
   * for governed completion because base-FIM re-opens a prompt-injection surface (ADR-0042 D5).
   */
  readonly infillingAlignment?: InfillingAlignment | undefined;
  /**
   * Whether the voice provider advertises speech-to-text / transcription, i.e. controlled
   * composer dictation (audio in → text). Only meaningful for `kind: "voice"` (Issue #493).
   */
  readonly supportsSpeechInput?: boolean | undefined;
  /**
   * Whether the voice provider advertises speech output / synthesis (text → audio playback).
   * Only meaningful for `kind: "voice"` (Issue #493).
   */
  readonly supportsSpeechOutput?: boolean | undefined;
  /**
   * Whether speech synthesis accepts delivery instructions for tone, pacing, and intonation.
   * Only meaningful when speech output is supported; absent means fail-safe plain synthesis.
   */
  readonly supportsSpeechSynthesisInstructions?: boolean | undefined;
  /**
   * Whether the voice provider advertises Realtime WebRTC input, VAD, and live transcription.
   * Only meaningful for `kind: "voice"`. It grants no provider assistant response or output-audio
   * authority (ADR-0154).
   */
  readonly supportsRealtimeVoice?: boolean | undefined;
  /** Whether the realtime provider supports semantic end-of-turn detection. */
  readonly supportsSemanticTurnDetection?: boolean | undefined;
  /** Provider-specific input transcription model used for realtime dialogue. */
  readonly realtimeTranscriptionModel?: string | undefined;
  /**
   * Where a `kind: "voice"` provider runs (Issue #493, ADR-0100 D7). Declared explicitly, never
   * inferred from the endpoint URL or environment name. Required when `kind === "voice"`.
   */
  readonly voiceProviderLocality?: VoiceProviderLocality | undefined;
  /**
   * The product voice personas this voice provider offers as OUTPUT voices (Issue #1557, ADR-0094
   * D2). CONTENT-FREE: persona enums only, never a provider voice id — the sensitive persona →
   * voice-id mapping lives on the credential-tier `ModelProviderConfig.voiceProfiles`. This field is
   * DERIVED at config parse time from that mapping (sorted canonical `VOICE_PERSONAS` order); it is
   * never an operator input key and is never persisted. Only meaningful for a `kind: "voice"`
   * provider that advertises speech output.
   */
  readonly supportedVoicePersonas?: readonly VoicePersona[] | undefined;
  /**
   * Optional per-token USD pricing (live-journey-readiness-1). Absent means the model carries no
   * known dollar cost: a caller enforcing a spend budget against an un-priced model must fail
   * closed (reason `spend-pricing-unavailable`) rather than silently treat it as free. Content-free
   * — a public list price, never a negotiated rate or an account-specific discount.
   */
  readonly pricing?: ModelCapabilityPricing | undefined;
}

/** Public per-million-token USD list price for a model capability. See {@link ModelCapability.pricing}. */
export interface ModelCapabilityPricing {
  readonly inputUsdPerMillionTokens: number;
  readonly outputUsdPerMillionTokens: number;
}

function normalizedCodingUseCase(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, "-");
}

const CODING_WORKBENCH_USE_CASES: ReadonlySet<string> = new Set([
  "code",
  "code-review",
  "coding",
  "coding-workflow",
  "local-coding-workflow",
  "software-development",
]);

/**
 * Why a capability can or cannot power the Coding Workbench at `nowMs`. A model that qualifies in
 * every other respect but whose forced tool-call proof is missing or older than
 * `TOOL_CALLING_VERIFICATION_MAX_AGE_MS` is `tool-calling-unverified`: the remedy is a new probe,
 * not another model. `at` lets an admitted run judge the proof as of its admission (F73); it is an
 * object for the reason `isToolCallingVerificationFresh` states (F76).
 */
export type CodingWorkbenchModelEligibility = "eligible" | "tool-calling-unverified" | "ineligible";

/**
 * Whether a configured model is structurally suitable for a Coding Workbench readiness probe.
 * Tool calling is deliberately excluded: the probe exists to discover that capability, so making
 * the provider claim a prerequisite would leave a fresh or changed configuration unable to heal.
 *
 * Every chat model is a candidate (owner decision for 1.1.1). The rule used to demand a manually
 * declared `workflowEligible` flag plus a coding use case, which a discovered gateway model never
 * carries: a customer whose models all passed the live tool-calling probe was offered none. What
 * admits a model to a run is the fresh forced tool-call proof, not a label.
 */
export function isCodingWorkbenchReadinessCandidate(capability: ModelCapability): boolean {
  return capability.kind === "chat";
}

/**
 * Whether the operator labelled the model for coding. It no longer gates anything; it only orders
 * the automatic readiness probe so a labelled coding model is tried before an unlabelled one.
 */
function hasCodingUseCase(capability: ModelCapability): boolean {
  return capability.preferredUseCases.some((value) =>
    CODING_WORKBENCH_USE_CASES.has(normalizedCodingUseCase(value)),
  );
}

/** Lists candidates: coding-labelled first, then by cost, keeping configuration order on ties. */
export function listCodingWorkbenchReadinessCandidates(
  capabilities: readonly ModelCapability[],
): readonly ModelCapability[] {
  return capabilities
    .filter((capability) => isCodingWorkbenchReadinessCandidate(capability))
    .sort(
      (left, right) =>
        Number(hasCodingUseCase(right)) - Number(hasCodingUseCase(left)) ||
        MODEL_COST_RANK[left.costClass] - MODEL_COST_RANK[right.costClass],
    );
}

/** Selects the cheapest configured structural candidate, preserving configuration order on ties. */
export function selectCodingWorkbenchReadinessCandidate(
  capabilities: readonly ModelCapability[],
): ModelCapability | undefined {
  return listCodingWorkbenchReadinessCandidates(capabilities).at(0);
}

/**
 * Whether the model claims tool calling: it is admitted to call tools, or Keiko's forced tool-call
 * probe verified it before. The gateway config loader stores a proof that aged out, or that no
 * longer matches the deployment's configuration, as `toolCalling: false`, so the flag alone read a
 * lapsed proof as a model that never called tools: after a restart the day after setup nothing
 * renewed the proof and the Workbench stayed blocked (1.1.8 lab). A refuted (`unsupported`) or
 * never concluded proof claims nothing.
 */
function claimsToolCalling(capability: ModelCapability): boolean {
  return capability.toolCalling || capability.toolCallingVerification?.status === "verified";
}

export function codingWorkbenchModelEligibility(
  capability: ModelCapability,
  at?: { readonly nowMs: number },
): CodingWorkbenchModelEligibility {
  const qualified =
    isCodingWorkbenchReadinessCandidate(capability) && claimsToolCalling(capability);
  if (!qualified) return "ineligible";
  return capability.toolCalling &&
    isToolCallingVerificationFresh(capability.toolCallingVerification, at)
    ? "eligible"
    : "tool-calling-unverified";
}

/**
 * Whether the Workbench does not offer this model right now only because the server is renewing
 * its tool-call proof. The server says so on the models wire (`toolCallingRenewalPending`); the
 * rest is structural, so a flagged model that is not a chat model, that was refuted, that never
 * claimed tool calling, that was observed unready, or that is already eligible is not "renewing".
 * A renewing choice waits with Start withheld (#3905). The Workbench can separately hold an
 * expired selection for a person to recheck without treating it as an ongoing renewal (#4630).
 */
export function isCodingWorkbenchProofRenewing(capability: ModelCapability): boolean {
  return (
    capability.toolCallingRenewalPending === true &&
    capability.conversationReady !== false &&
    capability.toolCallingVerification?.status !== "unsupported" &&
    codingWorkbenchModelEligibility(capability) === "tool-calling-unverified"
  );
}

/**
 * The single browser/server rule for models eligible to power the Coding Workbench, as of now. It
 * takes the capability alone, so it is safe to hand to `Array.filter` (F76); a caller that must
 * judge another instant uses `codingWorkbenchModelEligibility` with `{ nowMs }`. An actual failed
 * chat check excludes the model; unknown candidates remain visible while background checks run.
 */
export function isCodingWorkbenchModel(capability: ModelCapability): boolean {
  return (
    capability.conversationReady !== false &&
    codingWorkbenchModelEligibility(capability) === "eligible"
  );
}

/**
 * Whether the Workbench lists this model only so a person can ask for its tool-calling check: a
 * chat model the person activated (the server observed a successful chat check this process) whose
 * tool calling nobody confirmed (never concluded, or a proof that aged out) and nobody refuted.
 * After Gateway Setup, or after an activation whose tool-calling step ended without a verdict, such a
 * model is the only one the person has, and nothing else would ever check it: the check starts only
 * from an explicit action (ADR-0171 D2, amended 2026-11-19). A model the server is already renewing,
 * one that was refuted, one nobody activated and one whose proof is fresh but whose stored flag
 * disagrees with it are not candidates.
 */
export function isCodingWorkbenchToolCheckCandidate(capability: ModelCapability): boolean {
  if (
    !isCodingWorkbenchReadinessCandidate(capability) ||
    capability.conversationReady !== true ||
    capability.toolCallingVerification?.status === "unsupported" ||
    isCodingWorkbenchProofRenewing(capability)
  )
    return false;
  const eligibility = codingWorkbenchModelEligibility(capability);
  if (eligibility === "eligible") return false;
  return (
    eligibility === "ineligible" ||
    !isToolCallingVerificationFresh(capability.toolCallingVerification)
  );
}

// ─── Completion / infilling capability helpers (Issue #1210, ADR-0042 D5) ──────
// These are additive, optional fields: a future capability flag (e.g. `edit-prediction` for
// next-edit prediction) is another optional member, never a structural break, so
// CONVERSATION_CAPABILITY_CONTRACT_VERSION is intentionally NOT bumped (same precedent as the
// Epic #761 determinism flags). The single source of truth for "does a model satisfy the editor
// completion requirement?" lives in these pure, total predicates so the completion-model selection
// (keiko-model-gateway) and any consuming route can never disagree on what the capability means.
// Pure helpers live in contracts (not keiko-model-gateway) so the browser-tier `keiko-ui`/editor
// host can value-import them without crossing ADR-0019 trust rule 3 (UI → model-gateway/src is
// forbidden at error severity), mirroring `isConversationEligibleModel`.

// Whether the model advertises suffix-aware (FIM) completion at all. Total: a non-chat model can
// never infill, and an absent flag is treated as "no" (conservative default).
export function modelSupportsInfilling(capability: ModelCapability): boolean {
  return capability.kind === "chat" && capability.supportsInfilling === true;
}

// Whether the model is an aligned/instruct or edit-tuned infilling variant — the only postures
// eligible for GOVERNED editor completion. Fail-closed: a base endpoint or an undeclared alignment
// is rejected (the prompt-injection guardrail, ADR-0042 D5).
export function isAlignedInfillingModel(capability: ModelCapability): boolean {
  if (!modelSupportsInfilling(capability)) return false;
  return (
    capability.infillingAlignment === "instruct" || capability.infillingAlignment === "edit-tuned"
  );
}

// Whether the model is eligible for AS-YOU-TYPE ghost text: an aligned infilling variant AND a
// `fast` latency class. A `standard`/`slow` model is never elected for per-keystroke completion
// (ADR-0042 D5: the as-you-type query requires BOTH the FIM capability AND `latencyClass: "fast"`).
export function isAsYouTypeCompletionModel(capability: ModelCapability): boolean {
  return isAlignedInfillingModel(capability) && capability.latencyClass === "fast";
}

// ─── Completion-model selection result (content-free, serialisable) ────────────
// The stable, content-free result the completion (#1199) and inline-completion (#1200) routes
// consume. It carries only enum literals plus a configured model id — never buffer text, prompts,
// queries, or any customer content — so it is safe to serialise across the host/server boundary.

// The interaction mode the inline-completion feature should drive:
//   - "as-you-type"   — debounced ghost text backed by a fast, aligned FIM model.
//   - "manual"        — manual-invoke inline suggestion backed by an aligned FIM model that is too
//                       slow (`standard`/`slow`) for per-keystroke completion.
//   - "deterministic" — no governed FIM model is usable; degrade to the deterministic
//                       language-service completion path (#1198). Never a silent ungoverned model.
export type CompletionInteractionMode = "as-you-type" | "manual" | "deterministic";

// Why a model-backed mode was not chosen, present only when `mode === "deterministic"`:
//   - "no-infilling-model"        — no configured model advertises suffix-aware completion.
//   - "only-base-infilling-model" — infilling models exist but only as raw base / undeclared
//                                   alignment (rejected by the injection guardrail).
//   - "over-cost-ceiling"         — an aligned FIM model exists but every candidate exceeds the
//                                   caller's cost ceiling (#1206).
export type CompletionDegradeReason =
  "no-infilling-model" | "only-base-infilling-model" | "over-cost-ceiling";

export interface CompletionModelSelection {
  readonly mode: CompletionInteractionMode;
  // The selected configured model id. Present iff `mode !== "deterministic"`.
  readonly modelId?: string | undefined;
  // The selected model's latency class — the effective-latency awareness the feature uses to
  // confirm the interaction mode. Present iff a model is chosen.
  readonly latencyClass?: LatencyClass | undefined;
  // Present iff `mode === "deterministic"`.
  readonly degradeReason?: CompletionDegradeReason | undefined;
}

// ─── Voice capability predicates (Issue #493, ADR-0100 D2/D5) ──────────────────
// Pure, total predicates over a capability. They live in contracts (not keiko-model-gateway) so
// the browser-tier keiko-ui can value-import them without crossing ADR-0019 trust rule 3 (UI →
// model-gateway/src forbidden at error), mirroring `modelSupportsInfilling`. Every predicate is
// fail-closed: a non-voice kind, or an absent flag, is "no".

// Whether the capability is the voice modality at all.
export function isVoiceCapability(capability: ModelCapability): boolean {
  return capability.kind === "voice";
}

// Whether the voice provider advertises speech-to-text (dictation). Total: only a voice-kind model
// with the flag set qualifies.
export function modelSupportsSpeechInput(capability: ModelCapability): boolean {
  return capability.kind === "voice" && capability.supportsSpeechInput === true;
}

// Whether the voice provider advertises speech output (synthesis / playback).
export function modelSupportsSpeechOutput(capability: ModelCapability): boolean {
  return capability.kind === "voice" && capability.supportsSpeechOutput === true;
}

// Whether the voice provider advertises Realtime WebRTC input/VAD/transcription.
export function modelSupportsRealtimeVoice(capability: ModelCapability): boolean {
  return capability.kind === "voice" && capability.supportsRealtimeVoice === true;
}

export function isCompleteRealtimeVoiceCapability(capability: ModelCapability): boolean {
  return (
    modelSupportsRealtimeVoice(capability) &&
    (capability.realtimeTranscriptionModel?.trim().length ?? 0) > 0
  );
}

function selectCheapestVoiceCapability(
  capabilities: readonly ModelCapability[],
  supportsRole: (capability: ModelCapability) => boolean,
): ModelCapability | undefined {
  let selected: ModelCapability | undefined;
  for (const capability of capabilities) {
    if (!supportsRole(capability)) continue;
    if (
      selected === undefined ||
      MODEL_COST_RANK[capability.costClass] < MODEL_COST_RANK[selected.costClass]
    ) {
      selected = capability;
    }
  }
  return selected;
}

export function selectSpeechInputCapability(
  capabilities: readonly ModelCapability[],
): ModelCapability | undefined {
  return selectCheapestVoiceCapability(capabilities, modelSupportsSpeechInput);
}

export function selectSpeechOutputCapability(
  capabilities: readonly ModelCapability[],
): ModelCapability | undefined {
  return selectCheapestVoiceCapability(capabilities, modelSupportsSpeechOutput);
}

export function selectRealtimeVoiceCapability(
  capabilities: readonly ModelCapability[],
): ModelCapability | undefined {
  return selectCheapestVoiceCapability(capabilities, isCompleteRealtimeVoiceCapability);
}

// ─── Voice capability resolution result (content-free, serialisable) ───────────
// The stable, content-free result the BFF voice-capability endpoint returns and the UI reads
// before rendering any voice affordance. It carries only enum literals and booleans — never a
// provider base URL, credential, model id, audio buffer, or transcript — so it is safe to
// serialise across the host/server boundary and safe to log (Issue #493 AC4/AC5, by construction).

// The effective voice profile, ordered by the graceful-degradation ladder (ADR-0100 D2/architecture
// §5). `none` means no voice affordance is rendered at all.
export type VoiceProfile = "none" | "speech-to-text" | "speech-output" | "full-realtime";

// Why voice is unavailable (present only when `available` is false). Content-free.
//   - "no-voice-provider"    — no configured provider advertises a voice capability.
//   - "policy-disabled"      — voice is disabled by deployment policy (operator kill-switch).
//   - "provider-unreachable" — voice providers are configured but currently unreachable.
export type VoiceUnavailableReason =
  "no-voice-provider" | "policy-disabled" | "provider-unreachable";

// Transport posture for the resolved profile (ADR-0100 D3, ADR-0154). Both fields describe the
// productive Realtime input path and are true only when a complete Realtime deployment is available.
// Batch dictation and TTS use same-origin HTTP through the Model Gateway and advertise neither.
export interface VoiceTransportPosture {
  readonly websocketControl: boolean;
  readonly webrtcMedia: boolean;
}

export interface VoiceCapabilityResolution {
  // AC1: false when no voice model is configured (or voice is disabled / unreachable).
  readonly available: boolean;
  readonly profile: VoiceProfile;
  // Aggregate of the advertised voice sub-capabilities across reachable voice providers.
  readonly capabilities: {
    readonly speechToText: boolean;
    readonly speechOutput: boolean;
    readonly realtimeVoice: boolean;
    // Compatibility-only capability bit retained for existing consumers. Canonical Twin Voice does
    // not use provider tool calling; retrieval and memory remain owned by canonical Chat (ADR-0154).
    readonly realtimeToolCalling?: boolean | undefined;
  };
  readonly transport: VoiceTransportPosture;
  // Aggregate union of the product voice personas offered across reachable speech-output providers,
  // sorted in canonical `VOICE_PERSONAS` order (Issue #1557, ADR-0094 D2/D7).
  // CONTENT-FREE (persona enums only, never a voice id). REQUIRED: the empty array is the honest
  // "no personas available" value, so an STT-only or no-voice deployment reports `[]` rather than an
  // ambiguous absent field.
  readonly availableVoicePersonas: readonly VoicePersona[];
  // Locality of the elected voice provider(s); present only when a single locality is in effect.
  readonly providerLocality?: VoiceProviderLocality | undefined;
  // Present when `available` is false.
  readonly reason?: VoiceUnavailableReason | undefined;
}

// ─── Kind-aware voice provider availability (Issue #1557, ADR-0094 D3) ─────────
// Content-free descriptor that distinguishes a WORKING voice provider (advertises ≥1 usable voice
// sub-capability) from a model that is merely non-chat. The UI branches on `isConfiguredVoiceProvider`
// to render a positive "Voice provider" badge instead of the red chat-ineligibility warning (AC4),
// without making voice conversation-eligible. Deterministic and probe-free (ADR-0094 D3): every field
// is read from the already-parsed capability, never from a network call.

export interface VoiceProviderAvailability {
  // True when the capability is the voice modality AND advertises ≥1 voice sub-capability.
  readonly available: boolean;
  readonly speechToText: boolean;
  readonly speechOutput: boolean;
  readonly realtimeVoice: boolean;
  // The product voice personas advertised (sorted canonical order). Empty for an STT-only provider.
  readonly personas: readonly VoicePersona[];
  // The provider locality when declared; absent otherwise.
  readonly providerLocality?: VoiceProviderLocality | undefined;
}

// Whether the capability is a CONFIGURED, working voice provider: the voice modality advertising at
// least one of speech input / speech output / realtime voice. Fail-closed: a non-voice kind, or a
// voice kind with no advertised sub-capability, is false.
export function isConfiguredVoiceProvider(capability: ModelCapability): boolean {
  return (
    isVoiceCapability(capability) &&
    (modelSupportsSpeechInput(capability) ||
      modelSupportsSpeechOutput(capability) ||
      modelSupportsRealtimeVoice(capability))
  );
}

// The product voice personas a single capability offers, sorted in canonical `VOICE_PERSONAS` order
// and de-duplicated. Fail-closed: empty for a non-voice capability (even if a persona field is
// present — defence in depth alongside the config parser, which prevents that at parse time) or one
// that advertises none.
export function listVoicePersonas(capability: ModelCapability): readonly VoicePersona[] {
  if (!isVoiceCapability(capability)) {
    return [];
  }
  const declared = capability.supportedVoicePersonas;
  if (declared === undefined || declared.length === 0) {
    return [];
  }
  const present = new Set<VoicePersona>(declared);
  return VOICE_PERSONAS.filter((persona) => present.has(persona));
}

// Content-free availability descriptor for one capability (ADR-0094 D3). Total and probe-free.
export function describeVoiceProviderAvailability(
  capability: ModelCapability,
): VoiceProviderAvailability {
  const locality = capability.voiceProviderLocality;
  return {
    available: isConfiguredVoiceProvider(capability),
    speechToText: modelSupportsSpeechInput(capability),
    speechOutput: modelSupportsSpeechOutput(capability),
    realtimeVoice: modelSupportsRealtimeVoice(capability),
    personas: listVoicePersonas(capability),
    ...(locality !== undefined ? { providerLocality: locality } : {}),
  };
}

// ─── Request / response ───────────────────────────────────────────────────────

export interface ChatMessageTextContentPart {
  readonly type: "text";
  readonly text: string;
}

export interface ChatMessageImageUrlContentPart {
  readonly type: "image_url";
  readonly image_url: {
    readonly url: string;
  };
}

/**
 * A PDF document, inline: the OpenAI-compatible `file` part with a `data:application/pdf;base64,`
 * URL, the shape the `document_input` readiness probe verifies (`supportsDocumentInput`).
 */
export interface ChatMessageFileContentPart {
  readonly type: "file";
  readonly file: {
    readonly filename: string;
    readonly file_data: string;
  };
}

export type ChatMessageContentPart =
  ChatMessageTextContentPart | ChatMessageImageUrlContentPart | ChatMessageFileContentPart;

export interface ChatMessage {
  /** Provider continuation state; separate from answer/presentation, admitted by the server. */
  readonly reasoningContent?: string | undefined;
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content: string;
  readonly contentParts?: readonly ChatMessageContentPart[] | undefined;
  readonly toolCallId?: string | undefined;
  readonly toolCalls?: readonly NormalizedToolCall[] | undefined;
}

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

export type ResponseFormat =
  | { readonly type: "text" }
  | {
      readonly type: "json_schema";
      readonly schema: Record<string, unknown>;
      readonly name?: string | undefined;
      readonly strict?: boolean | undefined;
    };

export interface GatewaySamplingParameters {
  readonly temperature?: unknown;
  readonly topP?: unknown;
}

export type GatewaySamplingParameterName = "temperature" | "topP";

export interface GatewaySamplingParameterIssue {
  readonly parameter: GatewaySamplingParameterName;
  readonly message: string;
}

export const GATEWAY_TEMPERATURE_RANGE = Object.freeze({ min: 0, max: 2 });
export const GATEWAY_TOP_P_RANGE = Object.freeze({ min: 0, max: 1 });
const GATEWAY_TEMPERATURE_RANGE_LABEL = `${String(GATEWAY_TEMPERATURE_RANGE.min)} and ${String(
  GATEWAY_TEMPERATURE_RANGE.max,
)}`;
const GATEWAY_TOP_P_RANGE_LABEL = `${String(GATEWAY_TOP_P_RANGE.min)} and ${String(
  GATEWAY_TOP_P_RANGE.max,
)}`;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function isValidGatewayTemperature(value: unknown): value is number {
  return (
    isFiniteNumber(value) &&
    value >= GATEWAY_TEMPERATURE_RANGE.min &&
    value <= GATEWAY_TEMPERATURE_RANGE.max
  );
}

export function isValidGatewayTopP(value: unknown): value is number {
  return (
    isFiniteNumber(value) && value >= GATEWAY_TOP_P_RANGE.min && value <= GATEWAY_TOP_P_RANGE.max
  );
}

export function validateGatewaySamplingParameters(
  parameters: GatewaySamplingParameters,
): readonly GatewaySamplingParameterIssue[] {
  const issues: GatewaySamplingParameterIssue[] = [];
  if (parameters.temperature !== undefined && !isValidGatewayTemperature(parameters.temperature)) {
    issues.push({
      parameter: "temperature",
      message: `temperature must be a finite number between ${GATEWAY_TEMPERATURE_RANGE_LABEL}`,
    });
  }
  if (parameters.topP !== undefined && !isValidGatewayTopP(parameters.topP)) {
    issues.push({
      parameter: "topP",
      message: `topP must be a finite number between ${GATEWAY_TOP_P_RANGE_LABEL}`,
    });
  }
  return Object.freeze(issues);
}

export function isValidGatewaySamplingParameters(parameters: GatewaySamplingParameters): boolean {
  return validateGatewaySamplingParameters(parameters).length === 0;
}

export function assertValidGatewaySamplingParameters(parameters: GatewaySamplingParameters): void {
  const issues = validateGatewaySamplingParameters(parameters);
  if (issues.length === 0) return;
  throw new RangeError(issues.map((issue) => issue.message).join("; "));
}

export interface GatewayRequest {
  /** Trusted caller-owned conversation/run identity for transient provider continuation; never wire data. */
  readonly reasoningScope?: string | undefined;
  /** Server-produced projection/offer. Tool-bearing requests require this exact bound arm. */
  readonly toolCatalog?: GatewayToolAdvertisement | undefined;
  readonly modelId: string;
  readonly messages: readonly ChatMessage[];
  readonly responseFormat?: ResponseFormat | undefined;
  readonly stream?: boolean | undefined;
  readonly cancellationSignal?: AbortSignal | undefined;
  /**
   * Optional server-selected positive completion budget.  Adapters translate this
   * provider-neutral value to their provider-specific output-token parameter.
   */
  readonly maxOutputTokens?: number | undefined;
  /** Optional provider-neutral temperature for sampling; valid range is 0..2. */
  readonly temperature?: number | undefined;
  /** Optional provider-neutral nucleus sampling value; serialized as `top_p` for OpenAI APIs. */
  readonly topP?: number | undefined;
  /** Optional seed for deterministic sampling when the model supports it (Epic #761). */
  readonly seed?: number | undefined;
  /** Optional provider-neutral reasoning level, admitted only from the selected model capability. */
  readonly reasoningEffort?: ModelReasoningEffort | undefined;
  /**
   * Internal, server-chosen preference for how much reasoning a mechanical call should spend.
   * `"off"` asks an OpenAI-compatible adapter for the wire-only `reasoning_effort: "none"`; `"low"`
   * asks for `"low"`, and only from a model whose capability lists that level or a deployment the
   * adapter has seen reasoning in an earlier answer, so it never switches reasoning on for an
   * undeclared model that answers without it (#4844). Either applies
   * only when no explicit `reasoningEffort` or provider requirement already decides. It is
   * deliberately not a `ModelReasoningEffort` value and never user-selectable (#3640); a provider
   * that rejects the parameter is retried once without it, and that deployment is not asked again.
   */
  readonly reasoningPreference?: "off" | "low" | undefined;
}

// ─── Tool-call normalisation ──────────────────────────────────────────────────

export interface NormalizedToolCall {
  /** Required on new tool-bearing gateway responses; alias remains provider transport data. */
  readonly invocation?: BoundToolInvocation | undefined;
  readonly id: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
  /**
   * Only on a call the gateway hands back to the coding runtime because its arguments are no JSON
   * object: text that no JSON parser accepts, sent in place of `arguments` (then empty), so the
   * runtime answers the model with the mistake and never runs the call with empty arguments.
   */
  readonly unparsedArguments?: string | undefined;
}

// ─── Usage metadata (first-class, non-optional on every response) ─────────────

export interface UsageMetadata {
  readonly requestId: string;
  readonly promptTokens: number;
  readonly completionTokens: number;
  /** Missing or invalid provider measurements keep zero placeholders for numeric consumers. */
  readonly unmeasuredTokens?: "prompt" | "completion" | "both" | undefined;
  readonly latencyMs: number;
  readonly costClass: CostClass;
  /**
   * The provider's own count of the completion tokens spent on reasoning
   * (`usage.completion_tokens_details.reasoning_tokens`). Absent when the provider does not report
   * it; never estimated (#3878).
   */
  readonly reasoningTokens?: number | undefined;
  /**
   * UTF-8 size of the reasoning (`reasoning_content`) the provider returned with this answer, as a
   * count only. Present when the answer carried reasoning, also where the gateway discarded the
   * reasoning itself, so its share of the completion stays measurable (#3878).
   */
  readonly reasoningBytes?: number | undefined;
  /**
   * The prompt's size including prompt-cache tokens the provider reports beside, not inside,
   * `prompt_tokens` (`cache_read_input_tokens`, `prompt_tokens_details.cached_tokens`). Present only
   * when it exceeds `promptTokens`; the gateway calibrates its admission from it, never from the
   * smaller figure that leaves the cached prefix out.
   */
  readonly totalPromptTokens?: number | undefined;
  /**
   * True when the provider reported top-level prompt-cache tokens that fit inside `prompt_tokens`,
   * so it cannot be told whether `prompt_tokens` includes them. The gateway does not calibrate
   * from such a report.
   */
  readonly promptCacheLayoutAmbiguous?: true | undefined;
}

// ─── Normalised response ──────────────────────────────────────────────────────

export type FinishReason =
  "stop" | "tool_calls" | "length" | "content_filter" | "error" | "cancelled";

/**
 * How the gateway's one steered repair of an answer the model could not use ended: an answer that
 * exhausted its output budget without a tool call or a final answer (#3873, F17), or one that ended
 * after reasoning without a tool call or any text (#3873, F23). `recovered` rides on the repaired
 * response (`NormalizedResponse.outputRepair`). The rest ride on the error the repaired attempt
 * surfaced (`GatewayError.outputRepair` in keiko-security) and name how that attempt ended, whichever
 * failure triggered the repair: `exhausted-again` (it spent the whole budget), `empty-again` (it
 * ended without any text or tool call) and `failed` (it failed for another reason, or the repair
 * never ran). A call whose first answer was usable, or whose budget could not hold a repair,
 * carries neither.
 */
export type GatewayOutputRepairOutcome = "recovered" | "exhausted-again" | "empty-again" | "failed";

/**
 * What the provider's own usage record says about an answer that ended without text or a tool call
 * (O-11). `provider-reported-output`: it reported completion tokens above zero, so it generated
 * output that never reached Keiko (a tool call its parser dropped, for example);
 * `no-provider-output`: it reported zero completion tokens; `usage-unavailable`: it reported no
 * usage at all, so the two cannot be told apart. A closed word, never content.
 */
export const GATEWAY_EMPTY_ANSWER_EVIDENCE = [
  "provider-reported-output",
  "no-provider-output",
  "usage-unavailable",
] as const;

export type GatewayEmptyAnswerEvidence = (typeof GATEWAY_EMPTY_ANSWER_EVIDENCE)[number];

export interface NormalizedResponse {
  readonly modelId: string;
  readonly content: string;
  readonly finishReason: FinishReason;
  /**
   * Set by the gateway when the provider reported no finish reason it recognizes, so `finishReason`
   * above is the default `stop`, not a measurement. Absent when the provider reported one.
   */
  readonly finishReasonUnreported?: true | undefined;
  readonly toolCalls: readonly NormalizedToolCall[];
  readonly structuredOutput: Record<string, unknown> | null;
  readonly usage: UsageMetadata;
  /**
   * The model's own reasoning beside the answer (#3878): what an OpenAI-compatible provider returns
   * as `reasoning_content` (LiteLLM's normalization of a reasoning parser's output or of Anthropic
   * thinking). Never part of `content`, unverified model text, and a body: it never enters the
   * Activity Log, a support export or run evidence, where only its counts may appear. Present only
   * when non-empty, and only on a call that asks for reasoning delivery (the gateway's local
   * `reasoningDelivery: "forward"`, set by the coding sidecar route alone); the gateway discards it
   * everywhere else.
   */
  readonly reasoning?: string | undefined;
  /**
   * Set by the gateway, never by a provider: this answer came from the one steered repair of a
   * preceding answer that exhausted its output budget (#3873, F17) or ended after reasoning without
   * a tool call or any text (#3873, F23). Absent on every first answer.
   */
  readonly outputRepair?: Extract<GatewayOutputRepairOutcome, "recovered"> | undefined;
  /**
   * Set by the gateway, never by a provider (#3873 review): the provider-reported usage of earlier
   * attempts of this call that the gateway discarded — the first answer of a steered repair, a tool
   * call the catalog rejected, a stream that failed after its usage arrived — so a caller that
   * meters every token the provider processed (the run's recorded usage) can count them.
   * `usage` keeps describing the answer itself. Counts only; absent when no discarded attempt
   * reported usage.
   */
  readonly discardedAttemptUsage?:
    | {
        readonly attemptCount: number;
        readonly promptTokens: number;
        readonly completionTokens: number;
        /** Discarded prompts whose usage could not establish the full cache-inclusive size. */
        readonly unknownPromptCount?: number;
      }
    | undefined;
}

// ─── Streaming (schema only — Wave 1 adapter does not process chunked streams) ─

export interface StreamDelta {
  readonly role?: "assistant" | undefined;
  readonly contentDelta?: string | undefined;
  readonly toolCallDelta?: Partial<NormalizedToolCall> | undefined;
  readonly finishReason?: FinishReason | undefined;
  readonly usage?: UsageMetadata | undefined;
}

export type StreamEvent =
  | { readonly type: "delta"; readonly delta: StreamDelta }
  | { readonly type: "done"; readonly response: NormalizedResponse };

// ─── Conversation eligibility (Issue #144 / Epic #142) ────────────────────────
// Why: the chat-completions dropdown must only show models that can actually
// hold a conversation by modality. This configured eligibility derives from the `kind`
// discriminant alone; the separate optional `conversationReady` field is a transient live
// observation that consumers must additionally require before productive chat. The pure helpers
// live in contracts (not in keiko-model-gateway) so
// the browser-tier `keiko-ui` package can value-import them without violating
// ADR-0019 trust rule 3 (UI → model-gateway/src is forbidden at error severity).
// Pinned by keiko-model-gateway/src/capabilities.test.ts (re-exported there).

export type ConversationIneligibilityReason =
  "embedding-only" | "ocr-vision-only" | "voice-only" | "non-chat";

// Why: see header — only `kind === "chat"` is conversation-eligible by
// construction. Pure, total, no side effects.
export function isConversationEligibleModel(capability: ModelCapability): boolean {
  return capability.kind === "chat";
}

// Why: returns a typed reason the UI can map to a localisable explanation
// without leaking provider URLs or credentials. Returns `undefined` for
// chat-eligible capabilities so callers can branch on presence. The lookup
// is total over `Exclude<ModelKind, "chat">` by construction — if a future
// `ModelKind` member is added in a CONVERSATION_CAPABILITY_CONTRACT_VERSION
// bump, this map will fail to typecheck (mandatory key missing), forcing the
// new member to be classified explicitly rather than silently leaking
// through as conversation-eligible.
const INELIGIBILITY_REASON_BY_KIND: Readonly<
  Record<Exclude<ModelKind, "chat">, ConversationIneligibilityReason>
> = {
  embedding: "embedding-only",
  "ocr-vision": "ocr-vision-only",
  voice: "voice-only",
};

export function explainConversationIneligibility(
  capability: ModelCapability,
): ConversationIneligibilityReason | undefined {
  if (capability.kind === "chat") return undefined;
  return INELIGIBILITY_REASON_BY_KIND[capability.kind];
}

// ─── Conversation default preference ─────────────────────────────────────────
// Choosing the DEFAULT conversation model among eligible chat capabilities ranks them in three
// tiers; order within a tier is preserved by the stable sort below, so the configured order keeps
// breaking ties. Pure and total; lives in contracts so the browser-tier UI picker and the
// server-side default selection can never disagree (mirrors isConversationEligibleModel).
//
// Customer field incident (0.3.11): a mode-less OCR model sat FIRST in the configured list. It
// answers a minimal chat probe while its backend is warm, so every "first eligible model wins"
// default durably pinned new chats to an engine that is useless for conversation. A declared
// chat-compatible mode is the only affirmative signal a gateway gives; a special-purpose id is
// the strongest negative one. Ranking is a PREFERENCE, never an eligibility gate — with one
// configured model the rank-2 entry is still chosen and still probed honestly.

// Rerank engines: a subset of the special-purpose markers that discovery additionally gives a ROLE
// (a reranker is wired into retrieval, not merely ranked down), and that the embedding id heuristic
// must never claim on a family prefix ("bge-reranker-v2-m3", "jina-reranker-v2").
const RERANK_ID_TOKENS: ReadonlySet<string> = new Set([
  "rerank",
  "reranker",
  "rerankers",
  "reranking",
]);

// Whole-token markers of engines that are not conversational. Every token names a family a gateway
// can plausibly host next to its chat models: speech and vision-to-text engines, rerankers,
// guard/moderation classifiers, embedding encoders and image generators. The match is token-wise, so
// "llama-guard-3" ranks down while "guardian-chat" and "clipboard-chat" do not.
const SPECIAL_PURPOSE_ID_TOKENS: ReadonlySet<string> = new Set([
  "ocr",
  "whisper",
  "speech",
  "tts",
  "asr",
  "stt",
  "transcribe",
  "transcription",
  ...RERANK_ID_TOKENS,
  "guard",
  "moderation",
  "embed",
  "embedding",
  "embeddings",
  "encoder",
  "colpali",
  "clip",
  "diffusion",
  "sdxl",
  "flux",
]);

function modelIdTokens(modelId: string): readonly string[] {
  return modelId.toLowerCase().split(/[^a-z0-9]+/u);
}

// Token-wise match so "dots.ocr" and "my-ocr-model" rank down while ordinary chat ids never can.
// The suffix form covers separator-free composites like "dotsocr"; it is deliberately limited to
// "ocr" — the only marker observed fused into an id in the field — because broader suffix
// matching starts swallowing legitimate names.
function isLikelySpecialPurposeModelId(modelId: string): boolean {
  return modelIdTokens(modelId).some(
    (token) => SPECIAL_PURPOSE_ID_TOKENS.has(token) || (token.length > 3 && token.endsWith("ocr")),
  );
}

/**
 * True when the id NAMES a rerank engine ("bge-reranker-v2-m3", "rerank-multilingual-v3.0",
 * "jina-reranker-v2-base-multilingual"). Token-wise, so a chat family that merely contains the
 * letters never matches. A NAME is a weaker statement than a declared `mode: "rerank"`: discovery
 * uses it only when the gateway declared no mode at all, and still verifies the engine with a live
 * probe before wiring it.
 */
export function isLikelyRerankModelId(modelId: string): boolean {
  return modelIdTokens(modelId).some((token) => RERANK_ID_TOKENS.has(token));
}

/**
 * The role a gateway's DECLARED model mode maps onto, FOR DISCOVERY. "rerank" is the retrieval
 * reranker lane: discovery never configures such a model as chat or embedding, and setup wires it
 * as the reranker only after a live two-document probe answers. "unsupported" means discovery will
 * not configure the model from this declaration — deliberately distinct from "unknown", so a
 * recognised speech/image/moderation engine is reported to the operator instead of silently
 * disappearing. It does NOT mean the product has no lane for that capability: speech has its own
 * configuration surface, which discovery populates separately.
 */
export type DeclaredModeRole = "chat" | "embedding" | "rerank" | "unsupported";

/**
 * Modes a provider may declare for a model. LiteLLM's `/model/info` `mode` is the vocabulary this
 * covers; "responses" is accepted for OpenAI-style gateways that name the Responses lane.
 */
export type DeclaredModelMode =
  | "chat"
  | "completion"
  | "responses"
  | "embedding"
  | "rerank"
  | "image_generation"
  | "audio_transcription"
  | "audio_speech"
  | "moderation";

// Total over DeclaredModelMode: adding a mode to the union without a role here fails the compile.
// A DECLARATION IS AUTHORITATIVE. Keiko is model-agnostic — a customer hosts whatever models they
// like behind their gateway, so the only trustworthy statement about what a model IS comes from
// the gateway itself. A name never overrides a declaration: it may express a PREFERENCE
// (conversationDefaultRank) and, ONLY for a model whose gateway declared no `mode` at all, it lets
// discovery recognise the rerank and embedding lanes (isLikelyRerankModelId,
// isLikelyEmbeddingModelId) — a recognition that is still verified by a live probe before a
// reranker is wired or an embedding model is persisted. A field incident bound a rerank endpoint
// named "bge-reranker-v2-m3" to every Knowledge Pod as its embedding model, purely because the id
// contains "bge".
const DECLARED_MODE_ROLES: Record<DeclaredModelMode, DeclaredModeRole> = {
  chat: "chat",
  completion: "chat",
  responses: "chat",
  embedding: "embedding",
  rerank: "rerank",
  image_generation: "unsupported",
  audio_transcription: "unsupported",
  audio_speech: "unsupported",
  moderation: "unsupported",
};

/**
 * Every mode Keiko recognises, DERIVED from the role table so the two cannot drift. Used to keep
 * foreign mode strings out of logs and wire payloads.
 */
export const DECLARED_MODEL_MODES: readonly DeclaredModelMode[] = Object.keys(
  DECLARED_MODE_ROLES,
) as DeclaredModelMode[];

/**
 * Closed vocabulary for "why discovery will not configure this model". Either a mode the gateway
 * declared and Keiko knows, or one of two fixed markers. A gateway-supplied string is never echoed:
 * `mode` is unbounded third-party text, and this union is what keeps it out of the diagnostic
 * channel and the setup response.
 */
export type GatewayModelUnsupportedReason =
  DeclaredModelMode | "unrecognised-mode" | "not-chat-capable";

/** One model discovery recognised but will not configure, with the reason it was refused. */
export interface GatewayUnsupportedDiscoveredModel {
  readonly id: string;
  readonly reason: GatewayModelUnsupportedReason;
}

/**
 * Maps a declared mode string onto the role Keiko can use it for. Unrecognised declarations are
 * "unsupported", NOT "chat": a gateway that names a mode Keiko does not know has still stated the
 * model is something specific, and guessing from the id is what this function exists to prevent.
 */
export function modelKindForDeclaredMode(mode: string): DeclaredModeRole {
  const normalized = mode.trim().toLowerCase();
  return Object.hasOwn(DECLARED_MODE_ROLES, normalized)
    ? DECLARED_MODE_ROLES[normalized as DeclaredModelMode]
    : "unsupported";
}

/**
 * Narrows a gateway-declared mode onto the closed reason vocabulary. A mode Keiko knows is echoed
 * as itself; anything else — including unbounded vendor text — collapses to one fixed marker.
 */
export function boundedUnsupportedReason(mode: string): GatewayModelUnsupportedReason {
  const normalized = mode.trim().toLowerCase();
  return Object.hasOwn(DECLARED_MODE_ROLES, normalized)
    ? (normalized as DeclaredModelMode)
    : "unrecognised-mode";
}

/** True when a declared mode names a chat-compatible lane. Single source for the chat vocabulary. */
export function isChatCompatibleDeclaredMode(mode: string): boolean {
  return modelKindForDeclaredMode(mode) === "chat";
}

/**
 * Preference tier for electing a DEFAULT conversation model:
 * 0 — discovery explicitly declared a chat-compatible mode;
 * 1 — no mode signal either way;
 * 2 — no declared chat mode AND the id names a special-purpose engine (OCR, speech, reranking).
 */
export function conversationDefaultRank(
  capability: Pick<ModelCapability, "id" | "chatModeDeclared">,
): 0 | 1 | 2 {
  if (capability.chatModeDeclared === true) return 0;
  return isLikelySpecialPurposeModelId(capability.id) ? 2 : 1;
}

/** Stable rank-ordering of conversation candidates; configured order breaks ties within a tier. */
export function preferredConversationModelOrder<
  T extends Pick<ModelCapability, "id" | "chatModeDeclared">,
>(models: readonly T[]): readonly T[] {
  return [...models].sort((a, b) => conversationDefaultRank(a) - conversationDefaultRank(b));
}

/**
 * Elects the DEFAULT conversation model. Tiers are walked in rank order; within a tier a
 * VERIFIED conversation probe wins, then an UNPROBED model. Verification never promotes a
 * worse-ranked model past a better-ranked candidate that is merely unprobed — a
 * special-purpose engine that happened to answer one probe while warm would otherwise capture
 * the default, which is the exact field capture this rank exists to prevent. A tier whose
 * members are all OBSERVED-unready is exhausted, so the walk falls through to the next tier
 * instead of forcing an admission already known to fail. Callers supply the tri-state
 * observation (true = verified, false = observed unready, undefined = never probed) because
 * the signal lives in different places (the UI reads the wire capability, the server reads
 * its observation store).
 */
export function electConversationDefault<
  T extends Pick<ModelCapability, "id" | "chatModeDeclared">,
>(models: readonly T[], observation: (model: T) => boolean | undefined): T | undefined {
  const ordered = preferredConversationModelOrder(models);
  for (const tier of [0, 1, 2] as const) {
    const members = ordered.filter((model) => conversationDefaultRank(model) === tier);
    const pick =
      members.find((model) => observation(model) === true) ??
      members.find((model) => observation(model) === undefined);
    if (pick !== undefined) return pick;
  }
  // Every candidate is observed-unready: return the best-ranked head so the caller's
  // admission yields the precise "not ready" error for the most legitimate candidate.
  return ordered.at(0);
}
