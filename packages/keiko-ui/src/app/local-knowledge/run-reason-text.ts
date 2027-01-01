// The server names why a run ended, why a pod's model does not fit and how contextual retrieval
// stands with closed codes. This is the one place a code becomes a sentence in the interface
// language; the server's own English sentence is never shown (#4885).

import type {
  CapsuleContextualRetrievalHealthSource,
  CapsuleContextualRetrievalHealthStatus,
  CapsuleEmbeddingCompatibilityReason,
  CapsuleHealth,
} from "@oscharko-dev/keiko-contracts";
import type { I18nTranslate, LocalKnowledgeMessageKey } from "./local-knowledge-i18n";

const RUN_ERROR_KEYS: Readonly<Record<string, LocalKnowledgeMessageKey>> = {
  EMBEDDING_GATEWAY_UNAVAILABLE: "localKnowledge.runError.searchModelUnreachable",
  EMBEDDING_ADAPTER_FAILED: "localKnowledge.runError.searchModelRefused",
  INCOMPATIBLE_EMBEDDING_IDENTITY: "localKnowledge.runError.searchModelChanged",
  SEARCH_MODEL_CHANGED: "localKnowledge.runError.searchModelChanged",
  SEARCH_MODEL_CHANGE_RUNNING: "localKnowledge.runError.searchModelChangeRunning",
  POD_INDEX_INCOMPLETE: "localKnowledge.runError.previousIndexKept",
  POD_INDEX_TEXT_UNAVAILABLE: "localKnowledge.runError.previousIndexKept",
  MAJORITY_DOCUMENTS_FAILED: "localKnowledge.runError.majorityFailed",
  INDEXING_INTERRUPTED: "localKnowledge.runError.interrupted",
  CANCELLED: "localKnowledge.runError.cancelled",
  PARSER_CANCELLED: "localKnowledge.runError.cancelled",
  INVALID_SCOPE: "localKnowledge.runError.sourceMissing",
  PATH_ESCAPE: "localKnowledge.runError.entryOutside",
  // The reader refused the location; without the prefix the pod's own model rules stopped the run.
  "DISCOVERY_FAILED:POLICY_DENIED": "localKnowledge.runError.sourceRefused",
  POLICY_DENIED: "localKnowledge.runError.policyDenied",
  READ_FAILED: "localKnowledge.runError.unreadable",
  STAT_FAILED: "localKnowledge.runError.unreadable",
  OVERSIZED_FILE: "localKnowledge.runError.oversized",
  UNSUPPORTED_FORMAT: "localKnowledge.runError.unsupported",
  PDF_BROKEN: "localKnowledge.runError.brokenPdf",
  ENOSPC: "localKnowledge.runError.diskFull",
  PAGE_PARSE_FAILED: "localKnowledge.runError.page",
  PAGE_TEXT_UNREADABLE: "localKnowledge.runError.page",
  PARSER_FAILED: "localKnowledge.runError.notParsed",
  PARSER_TIMEOUT: "localKnowledge.runError.notParsed",
  MALFORMED_INPUT: "localKnowledge.runError.notParsed",
  CHUNKING_FAILED: "localKnowledge.runError.notParsed",
  ENCRYPTED_PDF: "localKnowledge.runError.encrypted",
  ENCRYPTED_DOCUMENT: "localKnowledge.runError.encrypted",
  DOCUMENT_INTERNAL_ERROR: "localKnowledge.runError.documentInternal",
  INTERNAL_ERROR: "localKnowledge.runError.documentInternal",
  INDEXING_INTERNAL_ERROR: "localKnowledge.runError.internal",
  LIMIT_REACHED: "localKnowledge.runError.limit",
  DISCOVERY_LIMIT_REACHED: "localKnowledge.runError.limit",
  UNIT_LIMIT_REACHED: "localKnowledge.runError.oversized",
  RESOURCE_POLICY_EXCEEDED: "localKnowledge.runError.limit",
  CONTEXTUAL_RETRIEVAL_FAILED: "localKnowledge.runError.contextModel",
  PERSISTENCE_FAILED: "localKnowledge.runError.notSaved",
};

/** Why a run or its last document failed. An unknown code says so instead of guessing. */
export function runErrorText(code: string | undefined, t: I18nTranslate): string {
  const causes = code === undefined ? [] : [code, code.replace(/^DISCOVERY_FAILED:/u, "")];
  const known = causes.find((cause) => Object.hasOwn(RUN_ERROR_KEYS, cause));
  const key = known === undefined ? undefined : RUN_ERROR_KEYS[known];
  return t(key ?? "localKnowledge.runError.other");
}

const COMPATIBILITY_KEYS: Readonly<
  Record<CapsuleEmbeddingCompatibilityReason, LocalKnowledgeMessageKey>
> = {
  "current-model-matches-pinned": "localKnowledge.detail.compatibility.readyMessage",
  "gateway-config-missing": "localKnowledge.compatibility.noGateway",
  "no-current-embedding-model": "localKnowledge.compatibility.noModel",
  "pinned-model-not-configured": "localKnowledge.compatibility.modelChanged",
  "configured-model-not-embedding": "localKnowledge.compatibility.notASearchModel",
  "gateway-provider-mismatch": "localKnowledge.compatibility.endpointChanged",
  "pinned-model-not-central": "localKnowledge.compatibility.modelChanged",
};

export function compatibilityReasonText(
  reason: CapsuleEmbeddingCompatibilityReason,
  t: I18nTranslate,
): string {
  // A reason of a newer server is not in the table; the general sentence still names the next step.
  const key: LocalKnowledgeMessageKey | undefined = COMPATIBILITY_KEYS[reason];
  return t(key ?? "localKnowledge.detail.compatibility.fixGatewayMessage");
}

const COMPATIBILITY_LABEL_KEYS: Readonly<
  Record<CapsuleEmbeddingCompatibilityReason, LocalKnowledgeMessageKey>
> = {
  "current-model-matches-pinned": "localKnowledge.compatibility.label.ready",
  "gateway-config-missing": "localKnowledge.compatibility.label.noGateway",
  "no-current-embedding-model": "localKnowledge.compatibility.label.noModel",
  "pinned-model-not-configured": "localKnowledge.compatibility.label.notConfigured",
  "configured-model-not-embedding": "localKnowledge.compatibility.label.notASearchModel",
  "gateway-provider-mismatch": "localKnowledge.compatibility.label.endpointChanged",
  "pinned-model-not-central": "localKnowledge.compatibility.label.notActive",
};

/** The cause in a few words, for a card whose section already says the full sentence. */
export function compatibilityReasonLabel(
  reason: CapsuleEmbeddingCompatibilityReason | undefined,
  t: I18nTranslate,
): string {
  // An older server names no reason and a newer one may send another: neither shows as a code.
  return t(
    reason !== undefined && Object.hasOwn(COMPATIBILITY_LABEL_KEYS, reason)
      ? COMPATIBILITY_LABEL_KEYS[reason]
      : "localKnowledge.compatibility.label.unnamed",
  );
}

const CONTEXTUAL_SOURCE_KEYS: Readonly<
  Record<CapsuleContextualRetrievalHealthSource, LocalKnowledgeMessageKey>
> = {
  capsule: "localKnowledge.contextual.source.pod",
  env: "localKnowledge.contextual.source.environment",
  default: "localKnowledge.contextual.source.default",
};

/** Where the contextual retrieval settings of a pod come from. */
export function contextualSourceText(
  source: CapsuleContextualRetrievalHealthSource,
  t: I18nTranslate,
): string {
  return t(
    Object.hasOwn(CONTEXTUAL_SOURCE_KEYS, source)
      ? CONTEXTUAL_SOURCE_KEYS[source]
      : "localKnowledge.contextual.source.unknown",
  );
}

const CONTEXTUAL_KEYS: Readonly<
  Record<CapsuleContextualRetrievalHealthStatus, LocalKnowledgeMessageKey>
> = {
  disabled: "localKnowledge.contextual.disabled",
  ready: "localKnowledge.contextual.ready",
  "rebuild-required": "localKnowledge.contextual.rebuildRequired",
  degraded: "localKnowledge.contextual.degraded",
  unavailable: "localKnowledge.contextual.unavailable",
};

export function contextualStatusText(
  status: CapsuleContextualRetrievalHealthStatus,
  t: I18nTranslate,
): string {
  return t(CONTEXTUAL_KEYS[status]);
}

// "stale" names no cause of its own: it is said only when nothing else is (`staleReasonTexts`).
function lifecycleReasonTexts(
  state: CapsuleHealth["lifecycleState"],
  t: I18nTranslate,
): readonly string[] {
  return state === "error" ? [t("localKnowledge.staleReason.error")] : [];
}

function contextualReasonTexts(
  contextual: CapsuleHealth["contextualRetrieval"],
  t: I18nTranslate,
): readonly string[] {
  if (contextual === undefined) return [];
  const limited = contextual.status === "unavailable" || contextual.status === "degraded";
  return [
    ...(limited ? [contextualStatusText(contextual.status, t)] : []),
    ...(contextual.rebuildRequired ? [t("localKnowledge.contextual.rebuildRequired")] : []),
  ];
}

/** The reasons the pod should be processed again, from the same facts the server names them by. */
export function staleReasonTexts(
  health: Pick<
    CapsuleHealth,
    "staleReasons" | "embeddingCompatibility" | "contextualRetrieval" | "lifecycleState"
  >,
  t: I18nTranslate,
): readonly string[] {
  if (health.staleReasons.length === 0) return [];
  const compatibility = health.embeddingCompatibility;
  const reasons = [
    ...(compatibility !== undefined && compatibility.status !== "compatible"
      ? [compatibilityReasonText(compatibility.reason, t)]
      : []),
    ...lifecycleReasonTexts(health.lifecycleState, t),
    ...contextualReasonTexts(health.contextualRetrieval, t),
  ];
  return reasons.length > 0 ? reasons : [t("localKnowledge.staleReason.stale")];
}
