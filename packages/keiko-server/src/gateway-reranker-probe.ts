// The one live reranker probe. Gateway readiness runs it against the configured reranker; gateway
// setup runs the SAME two-document request against a discovered rerank engine before wiring it, so
// "the endpoint ranks" means exactly one thing on both surfaces.

import type { GatewayConfig } from "@oscharko-dev/keiko-model-gateway";

import type { UiHandlerDeps } from "./deps.js";
import { rerankSelection, type RerankSelection } from "./grounded-rerank-facade.js";

/** The document the probe query matches verbatim: a working reranker returns it first. */
const RERANKER_PROBE_TOP_DOCUMENT = "alpha readiness match";

interface RerankerProbeDocument {
  readonly text: string;
  readonly score?: number | undefined;
}

// The match sits second so pass-through and input-order fallback cannot pass.
const RERANKER_PROBE_DOCUMENTS: readonly RerankerProbeDocument[] = [
  { text: "unrelated beta" },
  { text: RERANKER_PROBE_TOP_DOCUMENT },
];
// Broken engines can return tiny values with a coincidentally correct order. The tolerance only
// applies to this exact-match probe. Provider scores on retrieval requests keep their own scale.
const PROBE_NEAR_ZERO_TOLERANCE = 1e-6;

export type RerankerProbeSelection = RerankSelection<RerankerProbeDocument>;

interface RerankerProbeInput {
  readonly deps: UiHandlerDeps;
  /** The config generation the probe reports against; `config.reranker` names the endpoint. */
  readonly config: GatewayConfig;
  readonly correlationId: string;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly signal?: AbortSignal | undefined;
}

export function requestRerankerProbe(input: RerankerProbeInput): Promise<RerankerProbeSelection> {
  return rerankSelection({
    deps: input.deps,
    gatewayConfig: input.config,
    query: RERANKER_PROBE_TOP_DOCUMENT,
    candidates: RERANKER_PROBE_DOCUMENTS,
    documentFor: (document) => document.text,
    applyScore: (document, result) => ({ ...document, score: result.relevanceScore }),
    topN: RERANKER_PROBE_DOCUMENTS.length,
    ...(input.fetchImpl === undefined ? {} : { fetchImpl: input.fetchImpl }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    correlationId: input.correlationId,
    readinessCheck: true,
    fallbackMode: "slice-topN",
  });
}

/** Require two scored documents with the match first and strictly higher. */
export function rerankerProbePassed(selection: RerankerProbeSelection): boolean {
  const [match, other] = selection.selected;
  if (selection.diagnostics.status !== "applied" || match?.text !== RERANKER_PROBE_TOP_DOCUMENT) {
    return false;
  }
  const matchScore = match.score;
  const otherScore = other?.score;
  return (
    matchScore !== undefined &&
    otherScore !== undefined &&
    Number.isFinite(matchScore) &&
    Number.isFinite(otherScore) &&
    matchScore > otherScore &&
    Math.max(Math.abs(matchScore), Math.abs(otherScore)) > PROBE_NEAR_ZERO_TOLERANCE
  );
}
