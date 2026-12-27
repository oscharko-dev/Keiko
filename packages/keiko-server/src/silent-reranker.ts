// A reranker that answered nothing within its wait is not asked again for a while, so one that hangs
// holds one answer and not every one after it. A slow reranker that does answer is waited for as
// long as before: no deadline changes here. After the pause one call asks it again (#4963).

import { CircuitBreaker, systemClock } from "@oscharko-dev/keiko-model-gateway/internal/resilience";
import { CircuitOpenError, type RerankerConfig } from "@oscharko-dev/keiko-model-gateway";

import type { UiHandlerDeps } from "./deps.js";
import { UNKNOWN_CORRELATION_ID } from "./correlation.js";
import { processServerLogSink } from "./process-log-sink.js";

const SILENT_RERANKER_PAUSE_MS = 5 * 60_000;

export interface SilentRerankerAdmission {
  /**
   * Report how the call ended. Only an unanswered one starts the pause, and any answer ends it, a
   * refusal included: a reranker that answers holds nothing.
   */
  readonly settle: (ended: "answered" | "unanswered" | "cancelled") => void;
}

// Keyed by the server instance's environment, which every per-request copy of its deps shares.
const PAUSES = new WeakMap<object, Map<string, CircuitBreaker>>();

function breakerFor(deps: UiHandlerDeps, reranker: RerankerConfig): CircuitBreaker {
  const known = PAUSES.get(deps.env) ?? new Map<string, CircuitBreaker>();
  PAUSES.set(deps.env, known);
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
  PAUSES.get(deps.env)?.delete(`${reranker.baseUrl}\n${reranker.modelId}`);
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
