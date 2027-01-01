// What embedding calls prove about the gateway: the one criterion the outage breaker counts by,
// for shared flushes, documents embedded alone and bounded large documents alike (FU-1219-06.1).

import type { IndexingJobError } from "@oscharko-dev/keiko-contracts";

export interface GatewayEvidence {
  /** The gateway answered: whatever streak of unanswered calls came before ends here. */
  readonly answered: boolean;
  /** A call was left unanswered, after that answer if there was one. It counts once. */
  readonly unanswered: boolean;
}

export const NO_GATEWAY_EVIDENCE: GatewayEvidence = Object.freeze({
  answered: false,
  unanswered: false,
});
const ANSWERED: GatewayEvidence = Object.freeze({ answered: true, unanswered: false });
const UNANSWERED: GatewayEvidence = Object.freeze({ answered: false, unanswered: true });

/**
 * Judges one call by all the chunks it carried and all the vectors it returned; a shared call is
 * judged as a whole, never by one document's share of it. Vectors without an error, and any
 * deterministic (answered) rejection, are an answer. Under transient errors only, the vectors that
 * did come back are none: a call that left half of its chunks or more without one is unanswered,
 * and one that lost fewer proves neither, so a live but flaky gateway is not given up on and does
 * not hide an outage either. Cancellations are the caller's own doing and prove nothing.
 */
export function gatewayEvidenceOf(
  chunkCount: number,
  vectorCount: number,
  errors: readonly IndexingJobError[],
): GatewayEvidence {
  // A text the tokenizer could not count was never sent, so it says nothing about the gateway.
  const evidential = errors.filter(
    (error) => error.code !== "CANCELLED" && error.code !== "CHUNKING_FAILED",
  );
  if (evidential.length === 0) return vectorCount > 0 ? ANSWERED : NO_GATEWAY_EVIDENCE;
  if (evidential.some((error) => error.transient !== true)) return ANSWERED;
  return vectorCount * 2 > chunkCount ? NO_GATEWAY_EVIDENCE : UNANSWERED;
}

/** The evidence of one document's calls in order; its unanswered calls count as one. */
export function followedBy(
  earlier: GatewayEvidence | undefined,
  later: GatewayEvidence,
): GatewayEvidence {
  if (earlier === undefined || later.answered) return later;
  return {
    answered: earlier.answered,
    unanswered: earlier.unanswered || later.unanswered,
  };
}

/** The streak of unanswered calls once this evidence is counted. */
export function streakAfter(streak: number, evidence: GatewayEvidence): number {
  return (evidence.answered ? 0 : streak) + (evidence.unanswered ? 1 : 0);
}
