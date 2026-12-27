// Typed gateway error taxonomy with stable string `code` discriminants. Callers switch on
// `error.code`; they never parse `error.message`. Every message is redacted at construction
// so errors are always safe to log or surface across trust boundaries (ADR-0003).

import type {
  GatewayEmptyAnswerEvidence,
  GatewayOutputRepairOutcome,
  NormalizedResponse,
  UsageMetadata,
} from "@oscharko-dev/keiko-contracts/runtime/gateway";
import { RedactingError } from "./base.js";

export const ERROR_CODES = {
  AUTHENTICATION: "GATEWAY_AUTHENTICATION",
  TRANSPORT: "GATEWAY_TRANSPORT",
  MODEL_REFUSAL: "GATEWAY_MODEL_REFUSAL",
  MALFORMED_TOOL_CALL: "GATEWAY_MALFORMED_TOOL_CALL",
  CONTEXT_OVERFLOW: "GATEWAY_CONTEXT_OVERFLOW",
  ATTEMPT_ADMISSION_DENIED: "GATEWAY_ATTEMPT_ADMISSION_DENIED",
  RATE_LIMIT: "GATEWAY_RATE_LIMIT",
  TIMEOUT: "GATEWAY_TIMEOUT",
  CALLER_DEADLINE: "GATEWAY_CALLER_DEADLINE",
  CANCELLED: "GATEWAY_CANCELLED",
  CIRCUIT_OPEN: "GATEWAY_CIRCUIT_OPEN",
  PROVIDER_ERROR: "GATEWAY_PROVIDER_ERROR",
  CONFIG_INVALID: "GATEWAY_CONFIG_INVALID",
  UNKNOWN_MODEL: "GATEWAY_UNKNOWN_MODEL",
  PROXY_UNREACHABLE: "GATEWAY_PROXY_UNREACHABLE",
  PROXY_AUTH_REQUIRED: "GATEWAY_PROXY_AUTH_REQUIRED",
  PROXY_EGRESS_FAILED: "GATEWAY_PROXY_EGRESS_FAILED",
  PROXY_BLOCKED_BY_POLICY: "GATEWAY_PROXY_BLOCKED_BY_POLICY",
  TLS_CA_FAILURE: "GATEWAY_TLS_CA_FAILURE",
  // #3591: a reasoning model that spends its whole output budget before any content is a
  // different, actionable failure from a generic provider error — the chat surfaces need to tell
  // them apart to show a distinct message, so this carries its own code instead of inheriting
  // PROVIDER_ERROR from ProviderOutputExhaustedError's base class.
  OUTPUT_EXHAUSTED: "GATEWAY_OUTPUT_EXHAUSTED",
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];
export type GatewayEgressErrorCode =
  | typeof ERROR_CODES.PROXY_UNREACHABLE
  | typeof ERROR_CODES.PROXY_AUTH_REQUIRED
  | typeof ERROR_CODES.PROXY_EGRESS_FAILED
  | typeof ERROR_CODES.PROXY_BLOCKED_BY_POLICY
  | typeof ERROR_CODES.TLS_CA_FAILURE;

// Token usage observed before a provider attempt failed or its answer was rejected.
// Numeric counts and the closed cache-layout marker keep partial usage body-free.
export interface PartialStreamUsage extends Pick<
  UsageMetadata,
  | "promptTokens"
  | "completionTokens"
  | "totalPromptTokens"
  | "promptCacheLayoutAmbiguous"
  | "unmeasuredTokens"
> {
  readonly streamedChars: number;
}

/** Spend settlement needs a complete report from the individual provider attempt. */
export function completePartialStreamUsage(
  usage: PartialStreamUsage | undefined,
): PartialStreamUsage | undefined {
  return usage?.unmeasuredTokens === undefined ? usage : undefined;
}

type DiscardedAttemptUsage = NonNullable<NormalizedResponse["discardedAttemptUsage"]>;
const discardedUsageByError = new WeakMap<Error, DiscardedAttemptUsage>();

/** Failure evidence travels with the original error without adding fields to diagnostics. */
export function retainDiscardedGatewayUsage(error: unknown, usage: DiscardedAttemptUsage): void {
  if (error instanceof Error && usage.attemptCount > 0)
    discardedUsageByError.set(error, { ...usage });
}

export function takeDiscardedGatewayUsage(error: unknown): DiscardedAttemptUsage | undefined {
  if (!(error instanceof Error)) return undefined;
  const usage = discardedUsageByError.get(error);
  discardedUsageByError.delete(error);
  return usage;
}

// The counts the PROVIDER's own usage record reported for the call that failed (O-11): present only
// for a count it actually sent, never a default, so a reader can tell "the provider generated output
// that never arrived" from "the provider generated nothing". Counts only, never content.
export interface ProviderReportedUsage {
  readonly completionTokens?: number;
  readonly reasoningTokens?: number;
}

export abstract class GatewayError extends RedactingError {
  abstract override readonly code: ErrorCode;
  abstract readonly retryable: boolean;
  // RB-6 (GEN-OBS-CORRELATION-503): the gateway's own per-call request id, attached at the throw site
  // so a FAILED model call — not just a successful one (usage.requestId) — can be tied back to the
  // gateway's record and to the server/UI correlation id. Optional so no constructor changes and no
  // existing GatewayError construction/test is affected.
  requestId?: string;
  // Observed usage for a failed or rejected provider attempt, attached at the throw site.
  partialUsage?: PartialStreamUsage;
  // O-11: the usage record the provider itself sent for the failed call, when it sent one (the final
  // `include_usage` chunk of a stream). Same attach-at-throw-site pattern as partialUsage, but absent
  // rather than zero when the provider reported nothing. Counts only, never content.
  providerUsage?: ProviderReportedUsage;
  // #3873 (F17, F23): set by the gateway when this error ended the one steered repair of an answer
  // that had exhausted its output budget or ended empty after reasoning — `exhausted-again` when the
  // repaired attempt spent the whole budget, `empty-again` when it ended without text or a tool call,
  // `failed` when it failed for another reason — so the caller can tell a repaired-and-failed turn
  // from a first failure the budget never allowed to repair. Same attach-at-throw-site pattern as
  // requestId above; a recovered repair rides on the response instead. A closed word, never content.
  outputRepair?: Exclude<GatewayOutputRepairOutcome, "recovered">;
}

export class AuthenticationError extends GatewayError {
  readonly code = ERROR_CODES.AUTHENTICATION;
  readonly retryable = false;
}

export class TransportError extends GatewayError {
  readonly code = ERROR_CODES.TRANSPORT;
  readonly retryable = true;
}

export class ModelRefusalError extends GatewayError {
  readonly code = ERROR_CODES.MODEL_REFUSAL;
  readonly retryable = false;
}

export class MalformedToolCallError extends GatewayError {
  readonly code = ERROR_CODES.MALFORMED_TOOL_CALL;
  readonly retryable: boolean = false;
}

export class ContextOverflowError extends GatewayError {
  readonly code = ERROR_CODES.CONTEXT_OVERFLOW;
  readonly retryable = false;
  // The deployment's total context window as the PROVIDER stated it in its own overflow answer
  // (vLLM: "maximum context length is N tokens" / "max_model_len=N"). Attached at the throw site,
  // like requestId; a count, never content. Absent for a local admission refusal.
  reportedContextWindowTokens?: number;
}

/** Caller attempt or cumulative token authority refused another dispatch, not its prompt size. */
export class CallerAttemptAdmissionError extends GatewayError {
  readonly code = ERROR_CODES.ATTEMPT_ADMISSION_DENIED;
  readonly retryable = false;
}

// A rate limit is always an HTTP 429 by definition (that is the status the provider used to
// signal it), so httpStatus defaults to 429 rather than requiring every call site to repeat the
// literal. The parameter exists — instead of hardcoding 429 into the field — only so a caller that
// somehow observes a different provider-reported status (there is none today; every known
// RateLimitError construction maps HTTP 429, see openai-adapter.ts's mapHttpError) is not forced
// to lie about it.
const DEFAULT_RATE_LIMIT_HTTP_STATUS = 429;
type RetryAfterHeaderState = "absent" | "valid" | "unparseable" | "elapsed";

export class RateLimitError extends GatewayError {
  readonly code = ERROR_CODES.RATE_LIMIT;
  readonly retryable = true;
  readonly retryAfterMs: number | null;
  readonly retryAfterHeader: RetryAfterHeaderState | undefined;
  // NEW: carried so a diagnostic record or a retry log line does not have to infer "429" from
  // errorKind === GATEWAY_RATE_LIMIT — a downstream consumer (e.g. a replay-script builder) can
  // read the status directly off the same shape ProviderError already exposes it through.
  readonly httpStatus: number;

  constructor(
    message: string,
    retryAfterMs: number | null = null,
    secrets: readonly string[] = [],
    httpStatus: number = DEFAULT_RATE_LIMIT_HTTP_STATUS,
    retryAfterHeader?: RetryAfterHeaderState,
  ) {
    super(message, secrets);
    this.retryAfterMs = retryAfterMs;
    this.httpStatus = httpStatus;
    this.retryAfterHeader = retryAfterHeader;
  }
}

export class TimeoutError extends GatewayError {
  readonly code: typeof ERROR_CODES.TIMEOUT | typeof ERROR_CODES.CALLER_DEADLINE =
    ERROR_CODES.TIMEOUT;
  readonly retryable: boolean = true;
}

/**
 * The time the CALLER allowed ran out, such as the short limit around an optional query rewrite. The
 * provider was not given its own time to answer, so this says nothing about the provider: it is
 * never retried, never counts against the model, and carries its own code, so no log line or notice
 * blames the provider for it.
 */
export class CallerDeadlineError extends TimeoutError {
  override readonly code = ERROR_CODES.CALLER_DEADLINE;
  override readonly retryable = false;
}

export class CancelledError extends GatewayError {
  readonly code = ERROR_CODES.CANCELLED;
  readonly retryable = false;
}

export class CircuitOpenError extends GatewayError {
  readonly code = ERROR_CODES.CIRCUIT_OPEN;
  readonly retryable = false;
}

// Provider 5xx responses are transient by the providers' own contracts (both
// OpenAI-compatible and Anthropic APIs document retry-with-backoff for
// 500/502/503/529), and a gateway such as LiteLLM answers 504 when the upstream model
// took too long — the peak-hour case Keiko waits out (owner decision 2026-12-12). Everything
// else a ProviderError carries (4xx validation, permission, not-found …) is terminal. Streamed calls retry only startup failures
// before delivering output;
// once an answer starts, the caller must never generate it again automatically.
const RETRYABLE_PROVIDER_HTTP_STATUS: ReadonlySet<number> = new Set([500, 502, 503, 504, 529]);

export class ProviderError extends GatewayError {
  // Explicit `ErrorCode` (rather than the inferred narrow literal) so a subclass — currently
  // ProviderOutputExhaustedError (#3591) — can override it with its own, more specific code.
  readonly code: ErrorCode = ERROR_CODES.PROVIDER_ERROR;
  readonly retryable: boolean;
  readonly httpStatus: number;
  readonly retryAfterMs: number | null;
  readonly retryAfterHeader: RetryAfterHeaderState | undefined;

  constructor(
    message: string,
    httpStatus: number,
    secrets: readonly string[] = [],
    retryAfterMs: number | null = null,
    retryAfterHeader?: RetryAfterHeaderState,
  ) {
    super(message, secrets);
    this.httpStatus = httpStatus;
    this.retryAfterMs = retryAfterMs;
    this.retryAfterHeader = retryAfterHeader;
    this.retryable = RETRYABLE_PROVIDER_HTTP_STATUS.has(httpStatus);
  }
}

// #3591 (1.1.7): a reasoning model that spends its whole output budget before the first content
// token answers with HTTP 200, `finish_reason: "length"` and no content. That is neither a broken
// stream nor a provider refusal; it is a budget the caller can raise. It keeps the provider error
// code (no wire change) and is never retried as is — the same request would exhaust the same budget.
// The gateway instead steers ONE repaired attempt, the same request plus a fixed system correction
// (#3873, F17); only a second exhaustion, or the repaired attempt's own failure, surfaces to the
// caller, marked on `outputRepair`.
export class ProviderOutputExhaustedError extends ProviderError {
  // Overrides ProviderError's inherited GATEWAY_PROVIDER_ERROR: the chat surfaces map on `.code`,
  // and this failure needs a distinct, actionable message (#3591) — httpStatus/retryable are still
  // set by the ProviderError constructor below (200 / false) and are unaffected by this override.
  override readonly code = ERROR_CODES.OUTPUT_EXHAUSTED;
  readonly outputExhausted = true;

  constructor(modelId: string, secrets: readonly string[] = []) {
    super(
      `provider exhausted the output budget for '${modelId}' before producing any content`,
      200,
      secrets,
    );
  }
}

// #3610: an HTTP 200 answer that completed without `finish_reason: "length"` and carries neither
// content nor a tool call — gpt-oss behind LiteLLM ends a turn this way when it drops a tool call
// and keeps only its reasoning. The provider answered, so this is neither a broken stream nor an
// outage: it never counts toward the circuit breaker, and the coding runtime reports it as its own
// turn-failure cause. It keeps the provider error code and message, so the chat surfaces and the
// wire are unchanged, and it is not retried as is. When the answer carried reasoning before it
// ended (`afterReasoning`, a flag and never the reasoning itself) the gateway steers ONE repaired
// attempt, the same request plus a fixed system correction (#3873, F23); only a second empty
// answer, or the repaired attempt's own failure, surfaces to the caller, marked on `outputRepair`.
export class ProviderEmptyAnswerError extends ProviderError {
  readonly emptyAnswer = true;
  // Whether the answer carried reasoning before it ended without text or a tool call — the one
  // empty answer the gateway steers a repair for. Set by the adapter that read the answer.
  readonly afterReasoning: boolean;
  // O-11: what the provider's usage record says about the answer that ended empty, set by the adapter
  // that read it. Absent only for an error built outside an adapter. A closed word, never content.
  emptyAnswerEvidence?: GatewayEmptyAnswerEvidence;

  constructor(modelId: string, secrets: readonly string[] = [], afterReasoning = false) {
    super(`provider returned an empty assistant response for '${modelId}'`, 200, secrets);
    this.afterReasoning = afterReasoning;
  }
}

// A provider answer the gateway cannot read, although the provider answered (HTTP 200): neither a
// transport cut nor an outage, so it never counts toward the circuit breaker and never opens the
// outage window. `json-invalid` is one complete SSE data line that is not JSON: a fault of that one
// answer, so it is retried with the provider's attempt count, like any other answer nothing could be
// done with. `size-exceeded` is an answer over the body size limit: the identical request produces
// the identical oversized answer, so it is final. `reason` is the closed class, never provider text.
export class ProviderResponseInvalidError extends ProviderError {
  override readonly retryable: boolean;
  readonly reason: "json-invalid" | "size-exceeded";

  constructor(
    modelId: string,
    reason: "json-invalid" | "size-exceeded",
    secrets: readonly string[] = [],
  ) {
    super(`provider response for '${modelId}' was unusable (${reason})`, 200, secrets);
    this.reason = reason;
    this.retryable = reason === "json-invalid";
  }
}

export class ConfigInvalidError extends GatewayError {
  readonly code = ERROR_CODES.CONFIG_INVALID;
  readonly retryable = false;
}

export class UnknownModelError extends GatewayError {
  readonly code = ERROR_CODES.UNKNOWN_MODEL;
  readonly retryable = false;
}

export class GatewayEgressError extends GatewayError {
  readonly code: GatewayEgressErrorCode;
  readonly retryable = false;

  constructor(code: GatewayEgressErrorCode, message: string, secrets: readonly string[] = []) {
    super(message, secrets);
    this.code = code;
  }
}
