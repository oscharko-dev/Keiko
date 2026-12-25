import {
  ACTIVITY_LOG_UNKNOWN_CORRELATION_ID,
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import {
  CallerDeadlineError,
  TimeoutError,
  type CancelledError,
} from "@oscharko-dev/keiko-security/errors/gateway";
import { deriveContextProfileFromCapability } from "@oscharko-dev/keiko-contracts/runtime/context-engineering";
import { abortError } from "./caller-abort.js";
import type { GatewayCallRequest } from "./gateway.js";
import type { ModelCapability, ModelProviderConfig, UsageMetadata } from "./types.js";
import {
  withCorrelationId,
  activityLogErrorKind,
  gatewayFailureEvidence,
  GATEWAY_FAILURE_EVIDENCE_FIELDS,
  type ModelGatewayLogSink,
} from "./observability.js";
import { createGatewayToolCatalogBridge } from "./toolCatalogBridge.js";
import {
  countGatewayPromptTokens,
  type GatewayPromptTokenInput,
} from "./prompt-token-accounting.js";
import { admitGatewayPrompt, contentPartCount } from "./prompt-admission.js";
import {
  calibrationLayout,
  calibrationPromptTokens,
  promptCalibrationKey,
  promptCalibrationMark,
  type PromptCalibrationLedger,
  type PromptCalibrationMark,
} from "./prompt-calibration.js";
import {
  countProviderPromptTokens,
  uncountedStatus,
  type ProviderTokenCount,
} from "./provider-token-counter.js";

const COUNTER_COOLDOWN_MS = 60_000;
const COUNTER_COOLDOWN = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "gateway.prompt.counter-cooldown",
  category: "gateway",
  owner: "keiko-model-gateway",
  emitter: "gateway-prompt-admission.ProviderPromptCounter.logCooldown",
  fields: {
    state: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["activated", "suppressed", "expired"],
    },
    modelIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 16 },
    remainingMs: { type: "number", dataClass: "duration", required: true },
    cooldownMs: { type: "number", dataClass: "duration", required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["gateway-context-admission"],
  proofIds: ["gateway.prompt.counter-cooldown.lifecycle"],
  releaseImpact: "patch",
});

const USAGE_REJECTED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "gateway.prompt.usage-rejected",
  category: "gateway",
  owner: "keiko-model-gateway",
  emitter: "gateway-prompt-admission.GatewayPromptAdmission.recordUsage",
  fields: {
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["implausibly-low", "implausibly-high", "ambiguous-cache-layout"],
    },
    reportedPromptTokens: { type: "integer", dataClass: "count", required: true },
    localPromptTokens: { type: "integer", dataClass: "count", required: true },
    modelIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 16 },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["gateway-context-admission"],
  proofIds: [
    "gateway.prompt.usage-rejected.implausibly-low",
    "gateway.prompt.usage-rejected.implausibly-high",
    "gateway.prompt.usage-rejected.ambiguous-cache-layout",
  ],
  releaseImpact: "patch",
});

const ADMISSION_FAILED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "gateway.prompt.admission-failed",
  category: "gateway",
  owner: "keiko-model-gateway",
  emitter: "gateway-prompt-admission.GatewayPromptAdmission.refuseBudget",
  fields: {
    ...GATEWAY_FAILURE_EVIDENCE_FIELDS,
    phase: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["counter", "validation"],
    },
    budgetMs: { type: "number", dataClass: "duration", required: true },
    elapsedMs: { type: "number", dataClass: "duration", required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["gateway-context-admission"],
  proofIds: ["gateway.prompt.admission-failed.budget"],
  releaseImpact: "patch",
});

/** A generation-authorized key need not have access to LiteLLM's management counter. */
export class ProviderPromptCounter {
  private readonly unavailableUntil = new Map<string, number>();
  constructor(private readonly now: () => number) {}

  async count(
    request: GatewayCallRequest,
    provider: ModelProviderConfig,
    log: ModelGatewayLogSink,
    fetchImpl?: typeof fetch,
  ): Promise<ProviderTokenCount> {
    // A call that counts locally neither waits out nor ends the counter's cooldown.
    const uncounted = uncountedStatus(request, provider);
    if (uncounted?.status === "withheld") return uncounted;
    const remaining = (this.unavailableUntil.get(provider.modelId) ?? 0) - this.now();
    if (remaining > 0) {
      this.logCooldown(request, provider, log, "suppressed", remaining);
      return { status: "unavailable" };
    }
    if (this.unavailableUntil.delete(provider.modelId))
      this.logCooldown(request, provider, log, "expired", 0);
    const result = await countProviderPromptTokens(request, provider, log, fetchImpl);
    if (
      (result.status === "unavailable" || result.status === "invalid") &&
      !request.cancellationSignal?.aborted
    ) {
      this.unavailableUntil.set(provider.modelId, this.now() + COUNTER_COOLDOWN_MS);
      this.logCooldown(request, provider, log, "activated", COUNTER_COOLDOWN_MS);
    }
    return result;
  }

  private logCooldown(
    request: GatewayCallRequest,
    provider: ModelProviderConfig,
    log: ModelGatewayLogSink,
    state: "activated" | "suppressed" | "expired",
    remainingMs: number,
  ): void {
    log.write(
      activityLogEvent(
        COUNTER_COOLDOWN,
        {
          correlationId:
            request.logContext?.correlationId ??
            log.correlationId ??
            ACTIVITY_LOG_UNKNOWN_CORRELATION_ID,
        },
        {
          state,
          remainingMs: Math.max(0, Math.ceil(remainingMs)),
          cooldownMs: COUNTER_COOLDOWN_MS,
          modelIdDigest: sha256Hex(provider.modelId).slice(0, 16),
          completeness: "complete",
          loss: "none",
        },
      ),
    );
  }
}

interface AdmissionOptions {
  readonly capability: ModelCapability;
  readonly provider: ModelProviderConfig;
  readonly log: ModelGatewayLogSink;
  readonly correlationId: string;
  readonly now: () => number;
  readonly catalogWallNow?: (() => number) | undefined;
  readonly counter: ProviderPromptCounter;
  /** Provider-reported usage of earlier prompts of this gateway; absent keeps the local estimate. */
  readonly calibration?: PromptCalibrationLedger | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}

/** One logical call, including corrective retries. Retains the measured floor if counting degrades. */
export class GatewayPromptAdmission {
  private previous: { estimated: number; measured: number } | undefined;
  private pending: PromptCalibrationMark | undefined;
  private readonly log: ModelGatewayLogSink;
  constructor(private readonly options: AdmissionOptions) {
    this.log = withCorrelationId(options.log, options.correlationId);
  }

  async admit(request: GatewayCallRequest, budgetMs: number): Promise<number> {
    const start = this.options.now();
    const tools = createGatewayToolCatalogBridge(
      request,
      { offerNow: this.options.now, wallNow: this.options.catalogWallNow },
      this.log,
      false,
    ).tools;
    const projected = {
      ...request,
      tools,
      logContext: { correlationId: this.options.correlationId },
      cancellationSignal: AbortSignal.any([
        AbortSignal.timeout(Math.max(1, Math.floor(budgetMs))),
        ...(request.cancellationSignal === undefined ? [] : [request.cancellationSignal]),
      ]),
    };
    const measured = await this.options.counter.count(
      projected,
      this.options.provider,
      this.log,
      this.options.fetchImpl,
    );
    this.remainingBudget(request, budgetMs, start, "counter");
    const estimated = this.remotePayloadEstimate(projected);
    admitGatewayPrompt(projected, this.options.capability, this.log, this.options.correlationId, {
      measured,
      retainedTokens: this.retainedTokenFloor(estimated, measured),
      reasoningField: this.options.provider.reasoningHistoryField,
      calibratedTokens: this.calibratedTokens(projected, estimated),
    });
    return this.remainingBudget(request, budgetMs, start, "validation");
  }

  private remainingBudget(
    request: GatewayCallRequest,
    budgetMs: number,
    start: number,
    phase: "counter" | "validation",
  ): number {
    const elapsedMs = Math.max(0, this.options.now() - start);
    if (request.cancellationSignal?.aborted)
      return this.refuseBudget(
        abortError(request.cancellationSignal, {
          timedOut: "request timed out during prompt admission",
          cancelled: "request cancelled during prompt admission",
        }),
        phase,
        budgetMs,
        elapsedMs,
      );
    const remaining = budgetMs - elapsedMs;
    if (remaining <= 0)
      return this.refuseBudget(
        new CallerDeadlineError("request budget exhausted during prompt admission"),
        phase,
        budgetMs,
        elapsedMs,
      );
    return remaining;
  }

  private refuseBudget(
    error: CancelledError | TimeoutError,
    phase: "counter" | "validation",
    budgetMs: number,
    elapsedMs: number,
  ): never {
    this.log.write(
      activityLogEvent(
        ADMISSION_FAILED,
        {
          correlationId: this.options.correlationId,
          errorKind: activityLogErrorKind(error),
        },
        {
          phase,
          budgetMs: Math.ceil(budgetMs),
          elapsedMs: Math.ceil(elapsedMs),
          ...gatewayFailureEvidence(this.log, error),
          completeness: "complete",
          loss: "none",
        },
      ),
    );
    throw error;
  }

  /** Records a completed call's usage, with the cache layout decided from the usage shape. */
  recordUsageOf(usage: UsageMetadata): void {
    this.recordUsage(calibrationPromptTokens(usage), calibrationLayout(usage));
  }

  /** Records the provider's real prompt usage of the last admitted prompt for later calibration. */
  recordUsage(providerPromptTokens: number, layout: "known" | "ambiguous" = "known"): void {
    const mark = this.pending;
    this.pending = undefined;
    if (mark === undefined) return;
    // An ambiguous cache layout cannot say whether the figure is the prompt's size or only its
    // uncached part, so it is never offered to the ledger: later prompts keep the local estimate.
    const outcome =
      layout === "ambiguous"
        ? "ambiguous-cache-layout"
        : this.options.calibration?.record(mark, providerPromptTokens);
    if (
      outcome !== "implausibly-low" &&
      outcome !== "implausibly-high" &&
      outcome !== "ambiguous-cache-layout"
    )
      return;
    // Counts and a digest only: the provider's figure is unusable for calibration (#4491).
    this.log.write(
      activityLogEvent(
        USAGE_REJECTED,
        { correlationId: this.options.correlationId },
        {
          reason: outcome,
          reportedPromptTokens: providerPromptTokens,
          localPromptTokens: mark.localTokens,
          modelIdDigest: sha256Hex(this.options.provider.modelId).slice(0, 16),
          completeness: "complete",
          loss: "none",
        },
      ),
    );
  }

  private remotePayloadEstimate(request: GatewayCallRequest & GatewayPromptTokenInput): number {
    const profile = deriveContextProfileFromCapability(this.options.capability);
    // The remote payload omits responseFormat, so the retained floor must omit it too.
    return countGatewayPromptTokens(
      { messages: request.messages, tools: request.tools },
      profile.tokenAccounting,
      {
        contextWindow: profile.maxInputTokens,
        reasoningHistoryField: this.options.provider.reasoningHistoryField,
      },
    );
  }

  private calibratedTokens(
    request: GatewayCallRequest & GatewayPromptTokenInput,
    estimated: number,
  ): number | undefined {
    const ledger = this.options.calibration;
    if (ledger === undefined) return undefined;
    const key = promptCalibrationKey(this.options.provider);
    // The raw text estimate leaves out what an image or document costs, so a provider figure that
    // includes them cannot be compared with it: such a prompt is never learned from.
    const hasMedia = contentPartCount(request, "image_url") + contentPartCount(request, "file") > 0;
    this.pending = hasMedia ? undefined : promptCalibrationMark(key, request, estimated);
    return ledger.calibrate(key, request, estimated);
  }

  private retainedTokenFloor(estimated: number, count: ProviderTokenCount): number | undefined {
    const retained =
      this.previous === undefined
        ? 0
        : this.previous.measured + Math.max(0, estimated - this.previous.estimated);
    const measured = Math.max(retained, count.tokens ?? 0);
    if (measured === 0) return undefined;
    this.previous = { estimated, measured };
    return retained > 0 ? retained : undefined;
  }
}
