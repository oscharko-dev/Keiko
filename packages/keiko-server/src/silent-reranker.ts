// A reranker that answered nothing within its wait is not asked again for a while, so one that hangs
// holds one answer and not every one after it. A slow reranker that does answer is waited for as
// long as before: no deadline changes here. After the pause one call asks it again (#4963).

import { isDeepStrictEqual } from "node:util";
import { CircuitBreaker, systemClock } from "@oscharko-dev/keiko-model-gateway/internal/resilience";
import { CircuitOpenError, type RerankerConfig } from "@oscharko-dev/keiko-model-gateway";

import type { UiHandlerDeps } from "./deps.js";
import { UNKNOWN_CORRELATION_ID } from "./correlation.js";
import { processServerLogSink } from "./process-log-sink.js";
import { currentGatewayConfig } from "./redaction-secrets.js";

const SILENT_RERANKER_PAUSE_MS = 5 * 60_000;

export interface SilentRerankerAdmission {
  /**
   * Report how the call ended. Only an unanswered one starts the pause, and any answer ends it, a
   * refusal included: a reranker that answers holds nothing.
   */
  readonly settle: (ended: "answered" | "unanswered" | "cancelled") => void;
}

// A settings save may keep the same model and URL. Rotate the map at admission, so an
// in-flight call settles only its own generation and no credentials enter the lookup key.
interface RerankerPauses {
  readonly generation: number | undefined;
  readonly breakers: Map<string, CircuitBreaker>;
}

const PAUSES = new WeakMap<object, RerankerPauses>();

function breakersFor(deps: UiHandlerDeps): Map<string, CircuitBreaker> {
  const generation = deps.gatewayConfig?.generation();
  const prior = PAUSES.get(deps.env);
  if (prior !== undefined && prior.generation === generation) return prior.breakers;
  const breakers = new Map<string, CircuitBreaker>();
  PAUSES.set(deps.env, { generation, breakers });
  return breakers;
}

function breakerFor(deps: UiHandlerDeps, reranker: RerankerConfig): CircuitBreaker {
  const known = breakersFor(deps);
  const key = `${reranker.baseUrl}\n${reranker.modelId}`;
  const breaker =
    known.get(key) ??
    new CircuitBreaker(
      reranker.modelId,
      { failureThreshold: 1, cooldownMs: SILENT_RERANKER_PAUSE_MS, halfOpenProbes: 1 },
      systemClock,
      deps.activityLog ?? processServerLogSink(),
    );
  known.set(key, breaker);
  return breaker;
}

/** Forget a pause once the reranker has proved that it answers. */
export function rerankerAnswers(deps: UiHandlerDeps, reranker: RerankerConfig): void {
  const pauses = PAUSES.get(deps.env);
  if (pauses === undefined || pauses.generation !== deps.gatewayConfig?.generation()) return;
  // Setup can probe a prospective configuration and readiness can finish after a settings save.
  if (!isDeepStrictEqual(currentGatewayConfig(deps)?.reranker, reranker)) return;
  pauses.breakers.delete(`${reranker.baseUrl}\n${reranker.modelId}`);
}

/** `undefined` while the reranker is paused: the caller keeps the order it already has. */
export function admitReranker(
  deps: UiHandlerDeps,
  reranker: RerankerConfig,
  signal: AbortSignal | undefined,
  correlationId: string | undefined,
): SilentRerankerAdmission | undefined {
  try {
    const admission = breakerFor(deps, reranker).assertAllowed(
      correlationId ?? UNKNOWN_CORRELATION_ID,
      signal,
    );
    return {
      settle: (ended): void => {
        if (ended === "answered") admission.settle("success");
        else admission.settle(ended === "unanswered" ? "failure" : "non-provider-fault");
      },
    };
  } catch (error) {
    if (error instanceof CircuitOpenError) return undefined;
    throw error;
  }
}
