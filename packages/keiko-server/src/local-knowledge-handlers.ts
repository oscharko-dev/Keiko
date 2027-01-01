import { readBoundedRequestBody, RequestBodyTooLargeError } from "./bounded-request-body.js";
export { stripTrailingSlashes } from "./embedding-provider-identity.js";
import { normalizedEndpointFingerprint } from "./embedding-provider-identity.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { IncomingMessage } from "node:http";
import {
  READ_STARTED_CODE,
  assessSourceBreadth,
  addSourceToCapsule,
  checkpointToProgress,
  composeCapsules,
  CompositionError,
  createSqliteAuditSink,
  contextualRetrievalStrategyKey,
  type ContextualRetrievalOptions,
  createDefaultParserRegistry,
  createCapsule,
  createProgressivePdfExtractor,
  deleteCapsule,
  deleteCapsuleSet,
  discoverExtractionCapabilities,
  getCapsule,
  isPodBeingIndexed,
  listCapsuleSets,
  listCapsuleSources,
  listCapsules,
  listKnowledgePodSummaries,
  listLargeDocumentCheckpoints,
  listResumableDocuments,
  adoptActiveCentralEmbedding,
  capsuleAnswersWhileIndexing,
  capsuleCanAnswer,
  readActiveCentralEmbedding,
  type CentralEmbeddingModelRef,
  readActiveCentralEmbeddingEpoch,
  readEmbeddingMigrationTarget,
  openKnowledgeStore,
  refreshRepositoryPod,
  removeSourceFromCapsule,
  resolveActiveCentralEmbedding,
  rowToIndexingJobRecord,
  type IndexingJobRow,
  runIndexingJob,
  storedEmbeddingProviderMatches,
  updateSourceScopeInCapsule,
  updateCapsuleEmbeddingModelIdentity,
  updateCapsuleDetails,
  updateCapsuleState,
  type CapsuleDetailsPatch,
  type CentralEmbeddingModel,
  type KnowledgeStore,
  type OcrAdapter,
  type PodModelReplacement,
} from "@oscharko-dev/keiko-local-knowledge";
import type {
  CapsuleReindexRequest,
  CapsuleHealth,
  CapsuleContextualRetrievalSettings,
  CapsuleContextualRetrievalHealth,
  CapsuleEmbeddingCompatibility,
  CapsuleLargeDocumentHealth,
  CapsuleReindexMode,
  CapsuleSetId,
  DocumentId,
  EmbeddingModelIdentity,
  ExtractionCapabilityAvailability,
  IndexingJobRecord,
  KnowledgeCapsule,
  KnowledgeCapsuleId,
  KnowledgeSource,
  KnowledgeSourceId,
  LargeDocumentJobProgress,
  LargeDocumentResourcePolicy,
  ParserDiagnostic,
  KnowledgeSourceScope,
  LocalKnowledgeCapsuleListEntry,
  LocalKnowledgeSourceConfirmation,
  LocalKnowledgeCapsuleSetListEntry,
  KnowledgePodModelUsePolicy,
  KnowledgePodSummary,
  KnowledgePodSummaryKind,
  UnsupportedDocumentGuidanceCode,
} from "@oscharko-dev/keiko-contracts";
import {
  activityLogErrorKindOr,
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  DEFAULT_DISCOVERY_OPTIONS,
  KnowledgeNotFoundError,
  KnowledgeStoreError,
  withKnowledgeSnapshot,
} from "@oscharko-dev/keiko-local-knowledge";
import {
  findIndexingRecoveryCandidate,
  openKnowledgeStoreForDeps,
  type IndexingRecoveryCandidate,
} from "./local-knowledge-store-open.js";
import { localOcrAdapterFromEnv } from "./local-knowledge-ocr-runtime.js";
import { capsuleRunSummaries } from "./local-knowledge-run-summary.js";
import { connectorPodAuthRef, hasOnlyConnectorSources } from "./atlassian/connectorPodSource.js";
import type { AtlassianSyncJobRegistry } from "./atlassian/syncService.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "./diagnostics-log.js";
import { correlationIdOrUnknown, newCorrelationId } from "./correlation.js";
import { errorKindOf, getServerLogger, type ServerLogger } from "./observability/index.js";
import { causeChain, keikoStackFrames } from "@oscharko-dev/keiko-activity-log";
import { processServerLogSink } from "./process-log-sink.js";
import { INDEXING_SEARCH_MODEL_CHANGED_ERROR_CODES } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-records";
import { CAPSULE_SET_MAX_MEMBERS } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge";
import {
  electConversationDefault,
  MODEL_COST_RANK,
} from "@oscharko-dev/keiko-contracts/runtime/gateway";
import { DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document";
import {
  DERIVED_SOURCE_DISPLAY_NAME_FALLBACK,
  derivedSourceNameShape,
  isKnowledgePodEvidenceSafeText,
  validateKnowledgePodSummary,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-pods";
import { isSafeQualityWarning } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document-validation";
import {
  standardPodModelUsePolicy,
  validateKnowledgePodModelUsePolicy,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import { stripUnsafeFormatChars } from "@oscharko-dev/keiko-contracts/runtime/text-safety";
import {
  validateCapsuleContextualRetrievalSettings,
  validateCapsuleReindexRequest,
  validateKnowledgeSourceScope,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-validation";
import {
  currentConversationReadinessPresentation,
  currentGateway,
  currentGatewayConfig,
  currentGatewayEgressConfig,
  type UiHandlerDeps,
} from "./deps.js";
import type { RouteContext, RouteResult } from "./routes.js";
import { errorBody } from "./routes.js";
import {
  EMBEDDING_INSTRUCTION_VERSION,
  EMBEDDING_NORMALIZATION,
  findConfiguredCapability,
  listConfiguredCapabilities,
  requestOpenAIEmbedding,
  requestOpenAIEmbeddingBatch,
  assertCompatibleEmbeddingIdentity,
  verifyEmbeddingCapability,
  type GatewayConfig,
  type ModelProviderConfig,
  type OpenAIEmbeddingAdapter,
  type OpenAIEmbeddingBatchOutcome,
  type OpenAIEmbeddingBatchRequest,
  type OpenAIEmbeddingOutcome,
  type OpenAIEmbeddingRequest,
} from "@oscharko-dev/keiko-model-gateway";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import {
  projectPodList,
  recordedSelectedFileDenial,
  recordedSourceDenial,
  withRefusedPods,
  withRefusedSources,
} from "./local-knowledge-source-access.js";
import {
  LocalKnowledgeIndexingBusyError,
  localKnowledgeIndexingRegistry,
} from "./local-knowledge-indexing-registry.js";

const MAX_BODY_BYTES = 32_000;
// F4 (Epic #189): cap unbounded BFF response collections so a worst-case capsule with
// thousands of parser diagnostics / job rows cannot inflate a single JSON response.
const MAX_DIAGNOSTICS_PER_RESPONSE = 500;
const MAX_JOBS_PER_RESPONSE = 500;
const LOCAL_KNOWLEDGE_STORE_UNAVAILABLE_MESSAGE =
  "Local knowledge storage is unavailable. Check the local runtime state and try again.";

export class InvalidRequest extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "InvalidRequest";
  }
}

class BodyTooLargeError extends Error {
  public constructor() {
    super("body too large");
    this.name = "BodyTooLargeError";
  }
}

interface MutableContextualRetrievalOptions {
  enabled: true;
  chatGateway?: NonNullable<ContextualRetrievalOptions["chatGateway"]>;
  modelId?: string;
  promptVersion?: string;
  maxContextChars?: number;
  documentContextMaxChars?: number;
  strict?: true;
}

interface ResolvedContextualRetrievalOptionFields {
  readonly chatGateway?: NonNullable<ContextualRetrievalOptions["chatGateway"]>;
  readonly modelId?: string;
  readonly maxContextChars?: number;
  readonly documentContextMaxChars?: number;
  readonly strict: boolean;
}

function badRequest(code: string, message: string): RouteResult {
  return { status: 400, body: errorBody(code, message) };
}

function conflict(message: string, code = "LOCAL_KNOWLEDGE_CONFLICT"): RouteResult {
  return { status: 409, body: errorBody(code, message) };
}

type SearchModelChangedCode = (typeof INDEXING_SEARCH_MODEL_CHANGED_ERROR_CODES)[number];

function searchModelChangedCode(code: string): SearchModelChangedCode | undefined {
  return INDEXING_SEARCH_MODEL_CHANGED_ERROR_CODES.find((known) => known === code);
}

// LK-001 / LK-003 (Epic #189): structured 409 conflict variants that surface the
// affected capsule + job so the UI can route the user back to the right run without
// re-fetching the capsule detail.
function indexingConflict(
  code: "indexing-cancelled" | "indexing-already-running" | SearchModelChangedCode,
  message: string,
  capsuleId: string,
  jobId: string,
): RouteResult {
  return {
    status: 409,
    body: { ...errorBody(code, message), capsuleId, jobId },
  };
}

function serviceUnavailable(message: string): RouteResult {
  return { status: 503, body: errorBody("LOCAL_KNOWLEDGE_UNAVAILABLE", message) };
}

function notFound(message: string): RouteResult {
  return { status: 404, body: errorBody("NOT_FOUND", message) };
}

async function readBody(req: IncomingMessage, correlationId?: string): Promise<string> {
  try {
    return await readBoundedRequestBody(req, MAX_BODY_BYTES, undefined, correlationId);
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) throw new BodyTooLargeError();
    throw error;
  }
}

export async function readJsonObject(
  req: IncomingMessage,
  correlationId?: string,
): Promise<Record<string, unknown>> {
  if (req.method === undefined || req.method === "GET" || req.method === "HEAD") {
    return {};
  }
  const raw = await readBody(req, correlationId);
  if (raw.length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new InvalidRequest("Request body is not valid JSON.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new InvalidRequest("Request body must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

function parseScope(kind: string, json: string): KnowledgeSourceScope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (cause) {
    throw new KnowledgeStoreError(
      `Corrupt capsule_sources.scope_json (kind=${kind}): ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new KnowledgeStoreError(`Corrupt capsule_sources.scope_json (kind=${kind}).`);
  }
  return { kind, ...parsed } as KnowledgeSourceScope;
}

function scopeToJson(scope: KnowledgeSourceScope): string {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(scope)) {
    if (key === "kind") continue;
    copy[key] = value;
  }
  return JSON.stringify(copy);
}

// Capsule-management path: recover abandoned `running` jobs on open (recover: true) so a run left
// mid-flight by a crash/restart is reconciled to a terminal state before the handler reads it.
// Shares the store-open boilerplate + recovery body with the read path and the remediation path
// (GEN-DUP-NEAR-001 / GEN-DUP-NEAR-006); the recover flag preserves the intentional split.
export function openStoreForDeps(deps: UiHandlerDeps): {
  readonly store: ReturnType<typeof openKnowledgeStore>;
  readonly dbPath: string;
  close(): void;
} {
  return openKnowledgeStoreForDeps(deps, { recover: true });
}

function storageSizeBytes(dbPath: string): number {
  let total = 0;
  for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      total += statSync(path).size;
    } catch {
      // Optional sidecars or unopened DB paths are fine.
    }
  }
  return total;
}

interface EmbeddingSelectionConfig {
  readonly modelsMissingCredentials?: readonly string[];
  readonly providers: readonly { readonly modelId: string }[];
  readonly capabilities?: GatewayConfig["capabilities"];
  readonly retrieval?: GatewayConfig["retrieval"];
}

function configuredCapabilityForModel(
  config: EmbeddingSelectionConfig,
  modelId: string,
): ReturnType<typeof findConfiguredCapability> {
  return findConfiguredCapability(config, modelId);
}

function isConfiguredEmbeddingModel(config: EmbeddingSelectionConfig, modelId: string): boolean {
  return configuredCapabilityForModel(config, modelId)?.kind === "embedding";
}

function configuredEmbeddingProvider(
  config: GatewayConfig | undefined,
  modelId: string,
): ModelProviderConfig | undefined {
  if (config === undefined) return undefined;
  const provider = config.providers.find((entry) => entry.modelId === modelId);
  if (provider === undefined) return undefined;
  return isConfiguredEmbeddingModel(config, provider.modelId) ? provider : undefined;
}

function derivedVectorDimensions(modelId: string): number {
  const lower = modelId.toLowerCase();
  if (lower.includes("text-embedding-3-large")) return 3072;
  if (lower.includes("text-embedding-3-small") || lower.includes("text-embedding-ada-002")) {
    return 1536;
  }
  return 1536;
}

function provisionalEmbeddingIdentity(
  provider: ModelProviderConfig,
): KnowledgeCapsule["embeddingModelIdentity"] {
  return {
    provider: embeddingProviderIdentity(provider),
    modelId: provider.modelId,
    vectorDimensions: derivedVectorDimensions(provider.modelId),
    vectorMetric: "cosine",
    normalization: EMBEDDING_NORMALIZATION,
    instructionVersion: EMBEDDING_INSTRUCTION_VERSION,
  };
}

// Exported for the Atlassian connector sync service (Issue #2242), which drives the SAME
// indexing composition (provider resolution + embedding adapter) for connector pods instead of
// growing a second one.
export function configuredProviderForCapsule(
  deps: UiHandlerDeps,
  capsule: KnowledgeCapsule,
): ModelProviderConfig | undefined {
  const provider = configuredEmbeddingProvider(
    currentGatewayConfig(deps),
    capsule.embeddingModelIdentity.modelId,
  );
  if (provider === undefined) return undefined;
  return storedProviderMatchesConfiguredProvider(capsule.embeddingModelIdentity.provider, provider)
    ? provider
    : undefined;
}

interface ResolvedCapsuleEmbeddingProvider {
  readonly capsule: KnowledgeCapsule;
  readonly provider: ModelProviderConfig;
  // The verified central model the run itself moves the pod onto, when the pod is not on it yet.
  readonly replacement?: PodModelReplacement;
}

function embeddingIdentityMatchesCapsuleAlias(
  stored: EmbeddingModelIdentity,
  current: EmbeddingModelIdentity,
): boolean {
  if (
    stored.provider !== current.provider ||
    stored.vectorDimensions !== current.vectorDimensions ||
    stored.vectorMetric !== current.vectorMetric
  ) {
    return false;
  }
  if (stored.modelId === current.modelId) {
    return true;
  }
  return current.modelRevision !== undefined && stored.modelId === current.modelRevision;
}

async function probeConfiguredProviderForCapsule(
  deps: UiHandlerDeps,
  provider: ModelProviderConfig,
  capsule: KnowledgeCapsule,
): Promise<EmbeddingModelIdentity | undefined> {
  const adapter = localKnowledgeEmbeddingAdapterForProvider(deps, provider);
  try {
    const result = await verifyEmbeddingCapability(adapter, {
      modelId: provider.modelId,
      provider: embeddingProviderIdentity(provider),
      vectorMetric: capsule.embeddingModelIdentity.vectorMetric,
      expectedDimensions: capsule.embeddingModelIdentity.vectorDimensions,
      ...(capsule.embeddingModelIdentity.normalization !== undefined
        ? { normalization: capsule.embeddingModelIdentity.normalization }
        : {}),
      ...(capsule.embeddingModelIdentity.instructionVersion !== undefined
        ? { instructionVersion: capsule.embeddingModelIdentity.instructionVersion }
        : {}),
      ...(capsule.embeddingModelIdentity.dimensionsParam !== undefined
        ? { dimensionsParam: capsule.embeddingModelIdentity.dimensionsParam }
        : {}),
      includeSpaceFingerprint: true,
      timeoutMs: provider.timeoutMs,
    });
    return result.ok ? result.identity : undefined;
  } catch {
    return undefined;
  }
}

async function resolveIndexingProviderForCapsule(
  deps: UiHandlerDeps,
  store: ReturnType<typeof openKnowledgeStore>,
  capsule: KnowledgeCapsule,
): Promise<ResolvedCapsuleEmbeddingProvider | undefined> {
  const exact = configuredProviderForCapsule(deps, capsule);
  if (exact !== undefined) return { capsule, provider: exact };
  const providers = configuredEmbeddingProviders(currentGatewayConfig(deps));
  for (const provider of providers) {
    if (
      !storedProviderMatchesConfiguredProvider(capsule.embeddingModelIdentity.provider, provider)
    ) {
      continue;
    }
    const identity = await probeConfiguredProviderForCapsule(deps, provider, capsule);
    if (
      identity !== undefined &&
      embeddingIdentityMatchesCapsuleAlias(capsule.embeddingModelIdentity, identity)
    ) {
      const repaired = updateCapsuleEmbeddingModelIdentity(store, capsule.id, identity);
      return { capsule: repaired, provider };
    }
  }
  return undefined;
}

// A full re-index moves a pod onto the store's active central embedding model (#4821), even when its
// earlier model is still configured: retrieval answers only from pods of the active model.
function forceReembedProviderForCapsule(
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  correlationId: string | undefined,
): ModelProviderConfig | undefined {
  return activeCentralEmbeddingProvider(currentGatewayConfig(deps), store, { correlationId });
}

async function verifiedForceReembedIdentity(
  deps: UiHandlerDeps,
  provider: ModelProviderConfig,
  capsule: KnowledgeCapsule,
): Promise<
  | { readonly ok: true; readonly identity: EmbeddingModelIdentity }
  | { readonly ok: false; readonly message: string }
> {
  const adapter = localKnowledgeEmbeddingAdapterForProvider(deps, provider);
  try {
    const result = await verifyEmbeddingCapability(adapter, {
      modelId: provider.modelId,
      provider: embeddingProviderIdentity(provider),
      vectorMetric: capsule.embeddingModelIdentity.vectorMetric,
      ...(capsule.embeddingModelIdentity.normalization !== undefined
        ? { normalization: capsule.embeddingModelIdentity.normalization }
        : {}),
      ...(capsule.embeddingModelIdentity.instructionVersion !== undefined
        ? { instructionVersion: capsule.embeddingModelIdentity.instructionVersion }
        : {}),
      ...(capsule.embeddingModelIdentity.dimensionsParam !== undefined
        ? { dimensionsParam: capsule.embeddingModelIdentity.dimensionsParam }
        : {}),
      includeSpaceFingerprint: true,
      timeoutMs: provider.timeoutMs,
    });
    return result.ok
      ? { ok: true, identity: result.identity }
      : { ok: false, message: result.safeMessage };
  } catch {
    return { ok: false, message: "embedding capability preflight failed before full re-embed" };
  }
}

// Verifies the model a full re-index moves the pod onto. The pod itself stays untouched here: the run
// publishes the new model together with a complete index, so a run that is stopped or fails leaves
// the pod with the index it had.
async function resolveFullReindexModel(
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  capsule: KnowledgeCapsule,
  correlationId: string | undefined,
): Promise<ReindexProviderResolution> {
  // Read before the model is chosen and checked: a change of the active model that completes during the
  // check makes the choice outdated, and the run refuses it.
  const modelEpoch = readActiveCentralEmbeddingEpoch(store);
  const provider = forceReembedProviderForCapsule(deps, store, correlationId);
  if (provider === undefined) {
    return {
      ok: false,
      reason: "no-embedding-capable-model",
      message:
        "No configured embedding-capable model is available for a full re-embed. Configure the Model Gateway before refreshing this capsule.",
    };
  }
  const verified = await verifiedForceReembedIdentity(deps, provider, capsule);
  if (!verified.ok) return { ...verified, reason: "embedding-preflight-failed" };
  const { identity } = verified;
  if (searchModelChangeOwnsPod(store, capsule, identity)) {
    return {
      ok: false,
      reason: "search-model-change-open",
      message:
        "The search model of all Knowledge Pods is being changed. Finish or repeat that change in the Knowledge Pods hub first.",
    };
  }
  return { ok: true, resolved: { capsule, provider, replacement: { identity, modelEpoch } } };
}

// While a change of the search model is open, it alone moves pods from one model to another.
export function searchModelChangeOwnsPod(
  store: KnowledgeStore,
  capsule: KnowledgeCapsule,
  identity: EmbeddingModelIdentity,
): boolean {
  return (
    readEmbeddingMigrationTarget(store) !== undefined &&
    !assertCompatibleEmbeddingIdentity(capsule.embeddingModelIdentity, identity).ok
  );
}

function providerPublicIdentity(provider: ModelProviderConfig | undefined): string | undefined {
  return provider === undefined ? undefined : embeddingProviderIdentity(provider);
}

function baseEmbeddingCompatibilityFields(
  capsule: KnowledgeCapsule,
  provider?: ModelProviderConfig,
): Pick<
  CapsuleEmbeddingCompatibility,
  | "pinnedModelId"
  | "pinnedProvider"
  | "pinnedVectorDimensions"
  | "pinnedVectorMetric"
  | "currentModelId"
  | "currentProvider"
> {
  const currentProvider = providerPublicIdentity(provider);
  return {
    pinnedModelId: capsule.embeddingModelIdentity.modelId,
    pinnedProvider: capsule.embeddingModelIdentity.provider,
    pinnedVectorDimensions: capsule.embeddingModelIdentity.vectorDimensions,
    pinnedVectorMetric: capsule.embeddingModelIdentity.vectorMetric,
    ...(provider !== undefined ? { currentModelId: provider.modelId } : {}),
    ...(currentProvider !== undefined ? { currentProvider } : {}),
  };
}

const EMBEDDING_GATEWAY_MISSING_MESSAGE =
  "No embedding gateway configuration is loaded. Configure an embedding model, then run a full re-embed.";
const EMBEDDING_NO_CURRENT_MODEL_MESSAGE =
  "No embedding-capable model is currently configured. Configure one before indexing this capsule.";
const EMBEDDING_PINNED_MODEL_MISSING_MESSAGE =
  "The capsule is pinned to a different embedding model than the current Gateway configuration. Run full re-embed for the current model.";
const EMBEDDING_MODEL_NOT_EMBEDDING_MESSAGE =
  "The pinned model is configured, but it is not available as an embedding model.";
const EMBEDDING_GATEWAY_CHANGED_MESSAGE =
  "The configured embedding gateway endpoint changed for this capsule. Run full re-embed for the current model.";
const EMBEDDING_PINNED_MODEL_NOT_CENTRAL_MESSAGE =
  "The capsule was indexed with an embedding model that is no longer the central one. Run full re-embed for the current model.";
const EMBEDDING_COMPATIBLE_MESSAGE = "The pinned embedding model is configured for embeddings.";

function embeddingCompatibilityResult(
  capsule: KnowledgeCapsule,
  provider: ModelProviderConfig | undefined,
  status: CapsuleEmbeddingCompatibility["status"],
  reason: CapsuleEmbeddingCompatibility["reason"],
  message: string,
): CapsuleEmbeddingCompatibility {
  return {
    ...baseEmbeddingCompatibilityFields(capsule, provider),
    status,
    reason,
    message,
  };
}

function embeddingCompatibilityForPinnedProvider(
  config: GatewayConfig,
  capsule: KnowledgeCapsule,
  pinnedProvider: ModelProviderConfig,
  currentProvider: ModelProviderConfig | undefined,
): CapsuleEmbeddingCompatibility {
  if (!isConfiguredEmbeddingModel(config, pinnedProvider.modelId)) {
    return embeddingCompatibilityResult(
      capsule,
      currentProvider ?? pinnedProvider,
      "incompatible",
      "configured-model-not-embedding",
      EMBEDDING_MODEL_NOT_EMBEDDING_MESSAGE,
    );
  }
  if (
    !storedProviderMatchesConfiguredProvider(
      capsule.embeddingModelIdentity.provider,
      pinnedProvider,
    )
  ) {
    return embeddingCompatibilityResult(
      capsule,
      pinnedProvider,
      "incompatible",
      "gateway-provider-mismatch",
      EMBEDDING_GATEWAY_CHANGED_MESSAGE,
    );
  }
  if (currentProvider !== undefined && currentProvider.modelId !== pinnedProvider.modelId) {
    return embeddingCompatibilityResult(
      capsule,
      currentProvider,
      "incompatible",
      "pinned-model-not-central",
      EMBEDDING_PINNED_MODEL_NOT_CENTRAL_MESSAGE,
    );
  }
  return embeddingCompatibilityResult(
    capsule,
    pinnedProvider,
    "compatible",
    "current-model-matches-pinned",
    EMBEDDING_COMPATIBLE_MESSAGE,
  );
}

function embeddingCompatibilityForConfiguredProviders(
  config: GatewayConfig,
  capsule: KnowledgeCapsule,
  pinnedProvider: ModelProviderConfig | undefined,
  currentProvider: ModelProviderConfig | undefined,
): CapsuleEmbeddingCompatibility {
  if (currentProvider === undefined && pinnedProvider === undefined) {
    return embeddingCompatibilityResult(
      capsule,
      undefined,
      "unknown",
      "no-current-embedding-model",
      EMBEDDING_NO_CURRENT_MODEL_MESSAGE,
    );
  }
  if (pinnedProvider === undefined) {
    return embeddingCompatibilityResult(
      capsule,
      currentProvider,
      "incompatible",
      "pinned-model-not-configured",
      EMBEDDING_PINNED_MODEL_MISSING_MESSAGE,
    );
  }
  return embeddingCompatibilityForPinnedProvider(config, capsule, pinnedProvider, currentProvider);
}

function embeddingCompatibility(
  deps: UiHandlerDeps,
  capsule: KnowledgeCapsule,
  store: KnowledgeStore,
): CapsuleEmbeddingCompatibility {
  const config = currentGatewayConfig(deps);
  if (config === undefined) {
    return embeddingCompatibilityResult(
      capsule,
      undefined,
      "unknown",
      "gateway-config-missing",
      EMBEDDING_GATEWAY_MISSING_MESSAGE,
    );
  }
  const pinnedProvider = config.providers.find(
    (entry) => entry.modelId === capsule.embeddingModelIdentity.modelId,
  );
  return embeddingCompatibilityForConfiguredProviders(
    config,
    capsule,
    pinnedProvider,
    activeCentralEmbeddingProvider(config, store),
  );
}

function vectorCompatibility(
  deps: UiHandlerDeps,
  capsule: KnowledgeCapsule,
  store: KnowledgeStore,
): {
  readonly embeddingCompatibility: CapsuleEmbeddingCompatibility;
  readonly vectorCompatible: boolean;
  readonly staleReasons: readonly string[];
} {
  const compatibility = embeddingCompatibility(deps, capsule, store);
  const reasons: string[] = [];
  if (compatibility.status !== "compatible") reasons.push(compatibility.message);
  if (capsule.lifecycleState === "stale") {
    reasons.push("The capsule is marked stale and should be refreshed.");
  }
  if (capsule.lifecycleState === "error") {
    reasons.push("The last indexing run ended with errors.");
  }
  return {
    embeddingCompatibility: compatibility,
    vectorCompatible: compatibility.status === "compatible",
    staleReasons: reasons,
  };
}

function countStaleContextualRetrievalChunks(
  store: ReturnType<typeof openKnowledgeStore>,
  capsule: KnowledgeCapsule,
  options: ContextualRetrievalOptions | undefined,
): number {
  const prefix = `${contextualRetrievalStrategyKey(options)}|chunk=`;
  const row = store._internal.db
    .prepare(
      [
        "SELECT COUNT(*) AS n FROM chunks",
        "WHERE capsule_id = :c",
        "  AND (contextual_retrieval_key IS NULL",
        "    OR substr(contextual_retrieval_key, 1, :prefix_len) <> :prefix)",
      ].join(" "),
    )
    .get({
      c: String(capsule.id),
      prefix,
      prefix_len: prefix.length,
    }) as { readonly n: number } | undefined;
  return row?.n ?? 0;
}

function countContextualRetrievalChunksByStatus(
  store: ReturnType<typeof openKnowledgeStore>,
  capsule: KnowledgeCapsule,
  status: string,
): number {
  const row = store._internal.db
    .prepare("SELECT COUNT(*) AS n FROM chunks WHERE capsule_id = :c AND context_status = :status")
    .get({ c: String(capsule.id), status }) as { readonly n: number } | undefined;
  return row?.n ?? 0;
}

function contextualRetrievalSettingsForHealth(
  deps: UiHandlerDeps,
  capsule: KnowledgeCapsule,
): {
  readonly settings?: CapsuleContextualRetrievalSettings;
  readonly source: CapsuleContextualRetrievalHealth["source"];
} {
  if (capsule.contextualRetrieval !== undefined) {
    return { settings: capsule.contextualRetrieval, source: "capsule" };
  }
  const envSettings = envContextualRetrievalSettings(deps);
  if (envSettings !== undefined) {
    return { settings: envSettings, source: "env" };
  }
  return { source: "default" };
}

function contextualRetrievalHealthStatus(input: {
  readonly enabled: boolean;
  readonly strict: boolean;
  readonly unavailable: boolean;
  readonly rebuildRequired: boolean;
}): CapsuleContextualRetrievalHealth["status"] {
  if (input.unavailable) return input.strict ? "unavailable" : "degraded";
  if (input.rebuildRequired) return "rebuild-required";
  return input.enabled ? "ready" : "disabled";
}

function contextualRetrievalHealthMessage(
  status: CapsuleContextualRetrievalHealth["status"],
): string {
  if (status === "unavailable") {
    return "Contextual retrieval is enabled in strict mode, but the configured context model is not available.";
  }
  if (status === "degraded") {
    return "Contextual retrieval is enabled, but the context model is unavailable; indexing falls back to raw chunk text.";
  }
  if (status === "rebuild-required") {
    return "Contextual retrieval settings changed. Run full rebuild / rechunk to rebuild retrieval text.";
  }
  if (status === "ready") return "Contextual retrieval is enabled for the next indexing run.";
  return "Contextual retrieval is disabled.";
}

function resolvedContextualRetrievalOptions(
  deps: UiHandlerDeps,
  settings: CapsuleContextualRetrievalSettings | undefined,
): ContextualRetrievalOptions | undefined {
  return settings === undefined
    ? undefined
    : localKnowledgeContextualRetrievalOptionsForSettings(deps, settings);
}

function contextualRetrievalHealthCounts(
  store: ReturnType<typeof openKnowledgeStore>,
  capsule: KnowledgeCapsule,
  source: CapsuleContextualRetrievalHealth["source"],
  options: ContextualRetrievalOptions | undefined,
): Pick<CapsuleContextualRetrievalHealth, "staleChunkCount" | "degradedChunkCount"> {
  return {
    staleChunkCount:
      source === "default" ? 0 : countStaleContextualRetrievalChunks(store, capsule, options),
    degradedChunkCount: countContextualRetrievalChunksByStatus(store, capsule, "degraded"),
  };
}

function contextualRetrievalHealthOptionFields(
  options: ContextualRetrievalOptions | undefined,
): Pick<
  CapsuleContextualRetrievalHealth,
  "modelId" | "maxContextChars" | "documentContextMaxChars"
> {
  return {
    ...(options?.modelId !== undefined ? { modelId: options.modelId } : {}),
    ...(options?.maxContextChars !== undefined ? { maxContextChars: options.maxContextChars } : {}),
    ...(options?.documentContextMaxChars !== undefined
      ? { documentContextMaxChars: options.documentContextMaxChars }
      : {}),
  };
}

function contextualRetrievalHealth(
  deps: UiHandlerDeps,
  store: ReturnType<typeof openKnowledgeStore>,
  capsule: KnowledgeCapsule,
): CapsuleContextualRetrievalHealth {
  const { settings, source } = contextualRetrievalSettingsForHealth(deps, capsule);
  const options = resolvedContextualRetrievalOptions(deps, settings);
  const enabled = settings?.enabled === true;
  const strict = settings === undefined ? false : contextualRetrievalStrict(deps, settings);
  const { staleChunkCount, degradedChunkCount } = contextualRetrievalHealthCounts(
    store,
    capsule,
    source,
    options,
  );
  const unavailable = enabled && options?.chatGateway === undefined;
  const rebuildRequired = staleChunkCount > 0;
  const status = contextualRetrievalHealthStatus({
    enabled,
    strict,
    unavailable,
    rebuildRequired,
  });
  return {
    enabled,
    source,
    status,
    strict,
    rebuildRequired,
    staleChunkCount,
    degradedChunkCount,
    ...contextualRetrievalHealthOptionFields(options),
    message: contextualRetrievalHealthMessage(status),
  };
}

function contextualRetrievalHealthReasons(
  deps: UiHandlerDeps,
  store: ReturnType<typeof openKnowledgeStore>,
  capsule: KnowledgeCapsule,
): readonly string[] {
  if (
    capsule.contextualRetrieval === undefined &&
    !envFlagEnabled(deps.env.KEIKO_LOCAL_KNOWLEDGE_CONTEXTUAL_RETRIEVAL)
  ) {
    return [];
  }
  const options = localKnowledgeContextualRetrievalOptions(deps, capsule);
  const reasons: string[] = [];
  if (options?.enabled === true && options.chatGateway === undefined) {
    reasons.push(
      options.strict === true
        ? "Contextual retrieval is enabled in strict mode, but the configured context model is not available as a chat model. Indexing will fail until the model is configured."
        : "Contextual retrieval is enabled, but the configured context model is not available as a chat model. Indexing will fall back to raw chunk text.",
    );
  }
  if (countStaleContextualRetrievalChunks(store, capsule, options) > 0) {
    reasons.push(
      "Contextual retrieval settings changed. Run full rebuild / rechunk to rebuild retrieval text.",
    );
  }
  return reasons;
}

interface SourceStatsRow {
  readonly source_id: string;
  readonly display_name: string;
  readonly scope_kind: string;
  readonly scope_json: string;
  readonly indexed_count: number;
  readonly failed_count: number;
  readonly skipped_count: number;
}

function loadSourceStats(
  store: ReturnType<typeof openKnowledgeStore>,
  capsuleId: string,
): readonly {
  readonly sourceId: string;
  readonly displayName: string;
  readonly scope: KnowledgeSource["scope"];
  readonly indexedCount: number;
  readonly failedCount: number;
  readonly skippedCount: number;
}[] {
  const rows = store._internal.db
    .prepare(
      [
        "SELECT s.id AS source_id, ks.display_name, ks.scope_kind, ks.scope_json,",
        "  SUM(CASE WHEN d.status = 'extracted' THEN 1 ELSE 0 END) AS indexed_count,",
        "  SUM(CASE WHEN d.status = 'failed' THEN 1 ELSE 0 END) AS failed_count,",
        "  SUM(CASE WHEN d.status IN ('skipped', 'unsupported') THEN 1 ELSE 0 END) AS skipped_count",
        "FROM capsule_sources AS s",
        "JOIN knowledge_sources AS ks ON ks.id = s.id",
        "LEFT JOIN documents AS d ON d.capsule_id = s.capsule_id AND d.source_id = s.id",
        "WHERE s.capsule_id = :c",
        "GROUP BY s.id, ks.display_name, ks.scope_kind, ks.scope_json",
        "ORDER BY s.created_at ASC, s.id ASC",
      ].join(" "),
    )
    .all({ c: capsuleId }) as unknown as readonly SourceStatsRow[];
  return rows.map((row) => ({
    sourceId: row.source_id,
    displayName: row.display_name,
    scope: parseScope(row.scope_kind, row.scope_json),
    indexedCount: row.indexed_count,
    failedCount: row.failed_count,
    skippedCount: row.skipped_count,
  }));
}

interface ParserDiagnosticRow {
  readonly severity: string;
  readonly code: string;
  readonly message: string;
  readonly document_id: string | null;
  readonly page_number: number | null;
}

interface DiagnosticsPage {
  readonly items: readonly ParserDiagnostic[];
  readonly total: number;
}

function loadParserDiagnostics(
  store: ReturnType<typeof openKnowledgeStore>,
  capsuleId: string,
): DiagnosticsPage {
  const rows = store._internal.db
    .prepare(
      [
        "SELECT severity, code, message, document_id, page_number",
        "FROM parser_diagnostics",
        "WHERE capsule_id = :c AND code <> :readNote",
        "ORDER BY created_at DESC, id DESC",
        "LIMIT :limit",
      ].join(" "),
    )
    .all({
      c: capsuleId,
      readNote: READ_STARTED_CODE,
      limit: MAX_DIAGNOSTICS_PER_RESPONSE,
    }) as unknown as readonly ParserDiagnosticRow[];
  const totalRow = store._internal.db
    .prepare(
      "SELECT COUNT(*) AS n FROM parser_diagnostics WHERE capsule_id = :c AND code <> :readNote",
    )
    .get({ c: capsuleId, readNote: READ_STARTED_CODE }) as { readonly n: number };
  const items = rows.map((row) => ({
    severity: row.severity as ParserDiagnostic["severity"],
    code: row.code,
    message: row.message,
    ...(row.document_id !== null ? { documentId: row.document_id as DocumentId } : {}),
    ...(row.page_number !== null ? { pageNumber: row.page_number } : {}),
  }));
  return { items, total: totalRow.n };
}

interface UnsupportedReasonRow {
  readonly unsupported_reason: string | null;
}

// 0.3.0 release audit — this used to return English prose that the capsule health surface rendered
// verbatim under a translated heading, so a German operator read German labels with English next
// steps. The extraction reason is a server fact; the remediation wording is UI copy. The wire
// therefore carries the stable code and the UI resolves it against its own locale catalog.
function unsupportedGuidanceCodeFor(reason: string): UnsupportedDocumentGuidanceCode {
  if (reason === "pdf-no-text-layer" || reason === "pdf-not-implemented") return "pdf-needs-ocr";
  if (reason === "image-not-supported") return "image-needs-ocr";
  if (reason.startsWith("ocr-failed:")) return "ocr-failed";
  return "unsupported-format";
}

function loadUnsupportedGuidanceCodes(
  store: ReturnType<typeof openKnowledgeStore>,
  capsuleId: string,
): readonly UnsupportedDocumentGuidanceCode[] {
  const rows = store._internal.db
    .prepare(
      [
        "SELECT DISTINCT unsupported_reason",
        "FROM parsed_units",
        "WHERE capsule_id = :c AND kind = 'unsupported-media'",
        "ORDER BY unsupported_reason ASC",
      ].join(" "),
    )
    .all({ c: capsuleId }) as unknown as readonly UnsupportedReasonRow[];
  const codes = new Set<UnsupportedDocumentGuidanceCode>();
  for (const row of rows) {
    if (typeof row.unsupported_reason !== "string" || row.unsupported_reason.length === 0) continue;
    codes.add(unsupportedGuidanceCodeFor(row.unsupported_reason));
  }
  return [...codes];
}

interface FailedSourceIdRow {
  readonly source_id: string;
}

// An entry the one job reader had to repair: its source list or its status is not what was written.
function isDamagedJobEntry(row: IndexingJobRow, job: IndexingJobRecord): boolean {
  return job.status !== row.status || (job.sourceIds.length === 0 && row.source_ids_json !== "[]");
}

interface IndexingJobsPage {
  readonly items: readonly IndexingJobRecord[];
  readonly total: number;
}

// The Pod still opens; the repaired entries are named, never silently.
function reportDamagedJobEntries(
  deps: UiHandlerDeps,
  damagedCount: number,
  correlationId: string | undefined,
): void {
  emitServerDiagnostic(
    deps.diagnostics,
    serverDiagnosticFromError({
      correlationId: correlationIdOrUnknown(correlationId),
      operation: "local-knowledge.job-history",
      source: "local-knowledge.damaged-job-entry",
      error: new KnowledgeStoreError(`${String(damagedCount)} damaged indexing job entries`),
      redact: (message): string => String(deps.redactor(message)),
    }),
  );
}

function loadIndexingJobs(
  deps: UiHandlerDeps,
  store: ReturnType<typeof openKnowledgeStore>,
  capsuleId: KnowledgeCapsuleId,
  correlationId: string | undefined,
): IndexingJobsPage {
  const rows = store._internal.db
    .prepare(
      [
        "SELECT id, capsule_id, source_ids_json, started_at, finished_at, status,",
        "  total_documents, processed_documents, failed_documents, skipped_documents,",
        "  last_error_code, last_error_message, resume_token",
        "FROM indexing_jobs",
        "WHERE capsule_id = :c",
        "ORDER BY started_at DESC, id DESC",
        "LIMIT :limit",
      ].join(" "),
    )
    .all({
      c: capsuleId,
      limit: MAX_JOBS_PER_RESPONSE,
    }) as unknown as readonly IndexingJobRow[];
  const totalRow = store._internal.db
    .prepare("SELECT COUNT(*) AS n FROM indexing_jobs WHERE capsule_id = :c")
    .get({ c: capsuleId }) as { readonly n: number };
  const items = rows.map((row) => rowToIndexingJobRecord(row));
  const damaged = rows.filter((row) => isDamagedJobEntry(row, rowToIndexingJobRecord(row))).length;
  if (damaged > 0) reportDamagedJobEntries(deps, damaged, correlationId);
  return { items, total: totalRow.n };
}

// A paused replacement leaves its staged passages in place. Only the running pod owns
// them for display. A central change reports its counts in the migration panel instead.
function replacementProgress(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
): { readonly replacementProgress?: { readonly embedded: number; readonly total: number } } {
  if (!isPodBeingIndexed(capsuleId, "replacement")) return {};
  const embedded = countForTable(store, "vectors_shadow", capsuleId);
  const total = countForTable(store, "chunks", capsuleId);
  return total === 0 ? {} : { replacementProgress: { embedded, total } };
}

function countForTable(
  store: ReturnType<typeof openKnowledgeStore>,
  table: "documents" | "chunks" | "vectors" | "vectors_shadow",
  capsuleId: string,
): number {
  const row = store._internal.db
    .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE capsule_id = :c`)
    .get({ c: capsuleId }) as { readonly n: number };
  return row.n;
}

function countDocumentStatus(
  store: ReturnType<typeof openKnowledgeStore>,
  capsuleId: string,
  status: "failed" | "skipped" | "unsupported",
): number {
  if (status === "failed") {
    const row = store._internal.db
      .prepare("SELECT COUNT(*) AS n FROM documents WHERE capsule_id = :c AND status = 'failed'")
      .get({ c: capsuleId }) as { readonly n: number };
    return row.n;
  }
  if (status === "unsupported") {
    const row = store._internal.db
      .prepare(
        "SELECT COUNT(*) AS n FROM documents WHERE capsule_id = :c AND status = 'unsupported'",
      )
      .get({ c: capsuleId }) as { readonly n: number };
    return row.n;
  }
  const row = store._internal.db
    .prepare(
      "SELECT COUNT(*) AS n FROM documents WHERE capsule_id = :c AND status IN ('skipped', 'unsupported')",
    )
    .get({ c: capsuleId }) as { readonly n: number };
  return row.n;
}

function lastIndexedAt(
  store: ReturnType<typeof openKnowledgeStore>,
  capsuleId: string,
): number | undefined {
  const row = store._internal.db
    .prepare(
      "SELECT MAX(finished_at) AS finished_at FROM indexing_jobs WHERE capsule_id = :c AND finished_at IS NOT NULL",
    )
    .get({ c: capsuleId }) as { readonly finished_at: number | null };
  return row.finished_at ?? undefined;
}

// Bounded large-document ingestion (Epic #1160, Issue #1286). The active resource policy layers an
// optional operator-configured large-file threshold over the contract defaults.
function resolveLargeDocumentPolicy(): LargeDocumentResourcePolicy {
  const raw = process.env.KEIKO_LK_LARGE_DOC_THRESHOLD_BYTES;
  const threshold = raw === undefined ? Number.NaN : Number.parseInt(raw, 10);
  if (!Number.isFinite(threshold) || threshold <= 0) {
    return DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY;
  }
  return {
    ...DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY,
    largeFileThresholdBytes: Math.min(
      threshold,
      DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY.maxRawFileBytes,
    ),
  };
}

function countPartialCoverageDocuments(
  store: ReturnType<typeof openKnowledgeStore>,
  capsuleId: KnowledgeCapsuleId,
): number {
  const row = store._internal.db
    .prepare(
      // "text-only" has all the text; only a PDF's images were not looked at, which its warning says.
      "SELECT COUNT(*) AS n FROM extraction_checkpoints WHERE capsule_id = :c AND coverage NOT IN ('complete', 'text-only')",
    )
    .get({ c: capsuleId }) as { readonly n: number };
  return row.n;
}

// Distinct, browser-safe warning-severity diagnostic messages. The SELECT carries no paths or
// secrets (parser diagnostics are redacted at write time) and is bounded.
function loadQualityWarnings(
  store: ReturnType<typeof openKnowledgeStore>,
  capsuleId: KnowledgeCapsuleId,
): readonly string[] {
  const rows = store._internal.db
    .prepare(
      "SELECT DISTINCT message FROM parser_diagnostics WHERE capsule_id = :c AND severity = 'warning' ORDER BY message ASC LIMIT 50",
    )
    .all({ c: capsuleId }) as unknown as readonly { readonly message: string }[];
  return rows.map((row) => row.message).filter((message) => isSafeQualityWarning(message));
}

interface LargeDocumentIdentity {
  readonly safeDisplayName: string;
  readonly sizeBytes?: number;
}

// The name and the size the pod page shows for the document being read; both already belong to the
// document row the detail projection exposes, and the size is a count.
function largeDocumentIdentity(
  store: ReturnType<typeof openKnowledgeStore>,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
): LargeDocumentIdentity {
  const row = store._internal.db
    .prepare(
      "SELECT safe_display_name AS n, size_bytes AS s FROM documents WHERE capsule_id = :c AND id = :d",
    )
    .get({ c: capsuleId, d: String(documentId) }) as
    { readonly n: string; readonly s: number | null } | undefined;
  if (row === undefined) return { safeDisplayName: String(documentId) };
  return {
    safeDisplayName: row.n,
    ...(typeof row.s === "number" && row.s >= 0 ? { sizeBytes: row.s } : {}),
  };
}

function buildLargeDocumentHealth(
  store: ReturnType<typeof openKnowledgeStore>,
  capsule: KnowledgeCapsule,
  policy: LargeDocumentResourcePolicy,
  capabilities: ExtractionCapabilityAvailability,
): CapsuleLargeDocumentHealth {
  const progress: LargeDocumentJobProgress[] = listLargeDocumentCheckpoints(store, capsule.id).map(
    (checkpoint) => {
      const identity = largeDocumentIdentity(store, capsule.id, checkpoint.documentId);
      const progress = checkpointToProgress(checkpoint, identity.safeDisplayName);
      return identity.sizeBytes === undefined
        ? progress
        : { ...progress, sizeBytes: identity.sizeBytes };
    },
  );
  return {
    resourcePolicy: policy,
    capabilities,
    progress,
    resumableDocuments: listResumableDocuments(store, capsule.id),
    partialCoverageDocuments: countPartialCoverageDocuments(store, capsule.id),
    qualityWarnings: loadQualityWarnings(store, capsule.id),
  };
}

function localKnowledgeOcrAdapter(deps: UiHandlerDeps): OcrAdapter {
  return deps.localKnowledgeOcrAdapter ?? localOcrAdapterFromEnv(deps.env);
}

async function localKnowledgeExtractionCapabilitiesFor(
  adapter: OcrAdapter,
): Promise<ExtractionCapabilityAvailability> {
  return await discoverExtractionCapabilities({ ocr: adapter });
}

function localKnowledgeProgressiveExtractors(
  adapter: OcrAdapter,
  capabilities: ExtractionCapabilityAvailability,
): readonly ReturnType<typeof createProgressivePdfExtractor>[] {
  return [
    createProgressivePdfExtractor({
      ocr: { status: capabilities.ocr, ocrPage: adapter.ocrPage },
    }),
  ];
}

function indexingRecoveryHealth(
  recovery: IndexingRecoveryCandidate | undefined,
): Pick<CapsuleHealth, "indexingRecovery"> {
  if (recovery === undefined) return {};
  return {
    indexingRecovery: {
      jobId: recovery.job.id,
      state: recovery.state,
      sourceCount: recovery.job.sourceIds.length,
      processedDocuments: recovery.job.processedDocuments,
    },
  };
}

// Sync builds raw passages. Saved settings from an older client and environment defaults
// cannot make those passages stale or require a folder rebuild.
function retrievalHealthForPod(
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  capsule: KnowledgeCapsule,
  connectorOnly: boolean,
): Pick<CapsuleHealth, "contextualRetrieval" | "staleReasons"> {
  if (connectorOnly) return { staleReasons: [] };
  return {
    contextualRetrieval: contextualRetrievalHealth(deps, store, capsule),
    staleReasons: contextualRetrievalHealthReasons(deps, store, capsule),
  };
}

function buildCapsuleHealth(
  deps: UiHandlerDeps,
  store: ReturnType<typeof openKnowledgeStore>,
  dbPath: string,
  capsule: KnowledgeCapsule,
  connectorOnly: boolean,
): CapsuleHealth {
  const documentCount = countForTable(store, "documents", capsule.id);
  const chunkCount = countForTable(store, "chunks", capsule.id);
  const vectorCount = countForTable(store, "vectors", capsule.id);
  const failedDocuments = countDocumentStatus(store, capsule.id, "failed");
  const skippedDocuments = countDocumentStatus(store, capsule.id, "skipped");
  const unsupportedDocuments = countDocumentStatus(store, capsule.id, "unsupported");
  const compatibility = vectorCompatibility(deps, capsule, store);
  const retrieval = retrievalHealthForPod(deps, store, capsule, connectorOnly);
  const indexedAt = lastIndexedAt(store, capsule.id);
  const indexingRecovery = findIndexingRecoveryCandidate(store, capsule.id);
  // An unsupported document whose parsed unit carries no reason still owes the operator a next
  // step, so the generic code stands in rather than an empty list.
  const guidanceCodes =
    unsupportedDocuments > 0 ? loadUnsupportedGuidanceCodes(store, capsule.id) : [];
  const unsupportedGuidanceCodes: readonly UnsupportedDocumentGuidanceCode[] =
    unsupportedDocuments > 0 && guidanceCodes.length === 0 ? ["unsupported-format"] : guidanceCodes;
  return {
    capsuleId: capsule.id,
    sourceIds: capsule.sourceIds,
    lifecycleState: capsule.lifecycleState,
    ...(capsuleAnswersWhileIndexing(store, capsule) ? { answersWhileIndexing: true } : {}),
    storageSizeBytes: storageSizeBytes(dbPath),
    documentCount,
    chunkCount,
    vectorCount,
    ...(indexedAt !== undefined ? { lastIndexedAt: indexedAt } : {}),
    embeddingIdentity: capsule.embeddingModelIdentity,
    vectorCompatible: compatibility.vectorCompatible,
    embeddingCompatibility: compatibility.embeddingCompatibility,
    failedDocuments,
    skippedDocuments,
    unsupportedDocuments,
    unsupportedGuidanceCodes,
    ...retrieval,
    staleReasons: [...compatibility.staleReasons, ...retrieval.staleReasons],
    partialCoverageDocuments: countPartialCoverageDocuments(store, capsule.id),
    qualityWarnings: loadQualityWarnings(store, capsule.id),
    resumableDocuments: listResumableDocuments(store, capsule.id).length,
    ...indexingRecoveryHealth(indexingRecovery),
  };
}

function createEmbeddingAdapter(
  provider: ModelProviderConfig,
  requestImpl: (request: OpenAIEmbeddingRequest) => Promise<OpenAIEmbeddingOutcome>,
  batchImpl?: (request: OpenAIEmbeddingBatchRequest) => Promise<OpenAIEmbeddingBatchOutcome>,
  fallbackEgress?: ModelProviderConfig["egress"],
): OpenAIEmbeddingAdapter {
  const egress = provider.egress ?? fallbackEgress;
  const providerCreds = {
    endpoint: provider.baseUrl,
    apiKey: provider.apiKey,
    ...(provider.apiKeyHeaderName !== undefined
      ? { apiKeyHeaderName: provider.apiKeyHeaderName }
      : {}),
    ...(egress !== undefined ? { egress } : {}),
  };
  // The operator-configured provider timeout must govern the indexing embed path too. Without
  // this default the adapter fell back to its built-in 30s for every batch/scalar item while
  // the readiness probes honoured the configured value — raising timeoutMs visibly fixed the
  // probe and silently did nothing for indexing, sending the operator's diagnosis in circles.
  // Spread FIRST so an explicit per-request timeout (e.g. a preflight quick check) still wins.
  //
  // `log` rides the same defaults object, and it is what makes the whole model-gateway embedding
  // ladder — batch dispatch, the per-item degradation, every retry and every endpoint rejection —
  // visible for indexing, capability verification and connector sync alike. Without it those call
  // sites resolve the frozen no-op sink and the six-minute wall this log exists to explain leaves
  // no trace at all.
  const requestDefaults = { timeoutMs: provider.timeoutMs, log: processServerLogSink() };
  return {
    ...providerCreds,
    request: (request) => requestImpl({ ...requestDefaults, ...request, ...providerCreds }),
    // #189 GRD-004: the indexing batcher prefers this array-batch port when present, turning
    // up to batchSize per-chunk HTTPS round-trips into a single array call. Omitted when no
    // batch impl is wired (scalar-stub tests) so those keep the one-request-per-chunk path.
    ...(batchImpl !== undefined
      ? {
          requestBatch: (request: OpenAIEmbeddingBatchRequest) =>
            batchImpl({ ...requestDefaults, ...request, ...providerCreds }),
        }
      : {}),
  };
}

function requestEmbeddingImpl(
  deps: UiHandlerDeps,
): (request: OpenAIEmbeddingRequest) => Promise<OpenAIEmbeddingOutcome> {
  return deps.localKnowledgeEmbeddingRequest ?? requestOpenAIEmbedding;
}

const LOCAL_KNOWLEDGE_EMBEDDING_PREFLIGHT_SCOPES = new WeakMap<
  UiHandlerDeps,
  WeakMap<ModelProviderConfig, object>
>();

function embeddingPreflightScopesFor(deps: UiHandlerDeps): WeakMap<ModelProviderConfig, object> {
  const existing = LOCAL_KNOWLEDGE_EMBEDDING_PREFLIGHT_SCOPES.get(deps);
  if (existing !== undefined) return existing;
  const created = new WeakMap<ModelProviderConfig, object>();
  LOCAL_KNOWLEDGE_EMBEDDING_PREFLIGHT_SCOPES.set(deps, created);
  return created;
}

function embeddingPreflightCacheScopeForProvider(
  deps: UiHandlerDeps,
  provider: ModelProviderConfig,
): object {
  const scopes = embeddingPreflightScopesFor(deps);
  const existing = scopes.get(provider);
  if (existing !== undefined) return existing;
  const created = Object.freeze({});
  scopes.set(provider, created);
  return created;
}

// Exported for the Atlassian connector sync service (Issue #2242): the identical indexing-time
// embedding adapter composition every capsule indexing run already uses.
export function localKnowledgeEmbeddingAdapterForProvider(
  deps: UiHandlerDeps,
  provider: ModelProviderConfig,
): OpenAIEmbeddingAdapter {
  return createEmbeddingAdapter(
    provider,
    requestEmbeddingImpl(deps),
    requestEmbeddingBatchImpl(deps),
    currentGatewayEgressConfig(deps),
  );
}

// #189 GRD-004: returns the array-batch impl, or undefined to fall back to per-chunk scalar
// embedding. A test that stubs only the scalar request (localKnowledgeEmbeddingRequest) gets
// no batch port unless it also stubs the batch request — keeping existing call-count tests valid.
function requestEmbeddingBatchImpl(
  deps: UiHandlerDeps,
): ((request: OpenAIEmbeddingBatchRequest) => Promise<OpenAIEmbeddingBatchOutcome>) | undefined {
  if (deps.localKnowledgeEmbeddingRequest !== undefined) {
    return deps.localKnowledgeEmbeddingBatchRequest;
  }
  return requestOpenAIEmbeddingBatch;
}

function canonicalizeScopeRoot(scope: KnowledgeSourceScope): KnowledgeSourceScope {
  const safeRealPath = (path: string): string => {
    try {
      return nodeWorkspaceFs.realPath(path);
    } catch {
      return path;
    }
  };
  if (scope.kind === "folder" || scope.kind === "files") {
    return { ...scope, rootPath: safeRealPath(scope.rootPath) };
  }
  return { ...scope, repositoryRoot: safeRealPath(scope.repositoryRoot) };
}

function canonicalizeCapsuleSourceRoots(
  store: ReturnType<typeof openKnowledgeStore>,
  capsule: KnowledgeCapsule,
  correlationId: string | undefined,
): void {
  const now = store._internal.now();
  for (const source of listCapsuleSources(store, capsule.id)) {
    const canonicalScope = canonicalizeScopeRoot(source.scope);
    // Re-validate the deny-list against the canonical (realpath-resolved) root at index time,
    // not only at connect time. A folder that was safe when connected can later be moved or
    // symlink-swapped so its realpath resolves into a denied location (e.g. ~/.ssh); refuse to
    // index it rather than walking credential files inside it. Runs for every source, including
    // already-canonical ones, so it must precede the no-op skip below.
    if (recordedSourceDenial(canonicalScope, correlationId) !== undefined) {
      throw new InvalidRequest("Source path is in a denied location and cannot be indexed.");
    }
    if (JSON.stringify(canonicalScope) === JSON.stringify(source.scope)) {
      continue;
    }
    store._internal.db
      .prepare(
        "UPDATE knowledge_sources SET scope_json = :scope_json, updated_at = :updated_at WHERE id = :id",
      )
      .run({
        scope_json: scopeToJson(canonicalScope),
        updated_at: now,
        id: source.id,
      });
    store._internal.db
      .prepare(
        "UPDATE capsule_sources SET scope_json = :scope_json, updated_at = :updated_at WHERE capsule_id = :c AND id = :id",
      )
      .run({
        scope_json: scopeToJson(canonicalScope),
        updated_at: now,
        c: capsule.id,
        id: source.id,
      });
  }
}

function actionResponse(capsuleId: string): RouteResult {
  return { status: 200, body: { ok: true, capsuleId } };
}

function connectorPodSyncState(
  store: KnowledgeStore,
  capsule: KnowledgeCapsule,
  syncs: AtlassianSyncJobRegistry,
): Pick<LocalKnowledgeCapsuleListEntry, "connectorAuthRef" | "activeSyncJobId"> {
  const binding = connectorPodAuthRef(store, capsule);
  const { connectorAuthRef } = binding;
  if (connectorAuthRef === undefined) return binding;
  const activeSyncJobId = syncs.activeJobIdForCapsule(capsule.id, connectorAuthRef);
  return activeSyncJobId === undefined ? binding : { ...binding, activeSyncJobId };
}

async function buildCapsuleResponseBody(
  deps: UiHandlerDeps,
  store: ReturnType<typeof openKnowledgeStore>,
  dbPath: string,
  id: KnowledgeCapsuleId,
  correlationId: string | undefined,
): Promise<Record<string, unknown>> {
  const [capabilities, { resolveAtlassianSyncJobRegistry }] = await Promise.all([
    localKnowledgeExtractionCapabilitiesFor(localKnowledgeOcrAdapter(deps)),
    import("./atlassian/syncService.js"),
  ]);
  // A run can finish during discovery. Re-read the Pod together with its capped histories.
  // Health uses the same read-only model selection as a question, even before adoption.
  return withKnowledgeSnapshot(store, "read", () => {
    const stored = getCapsule(store, id);
    if (stored === undefined) throw new KnowledgeNotFoundError(`Capsule not found: ${id}`);
    const capsule = withRefusedSources(store, stored, correlationId);
    const connectorOnly = hasOnlyConnectorSources(store, stored);
    const diagnostics = loadParserDiagnostics(store, capsule.id);
    const jobs = loadIndexingJobs(deps, store, capsule.id, correlationId);
    return {
      capsule,
      ...connectorPodSyncState(store, capsule, resolveAtlassianSyncJobRegistry(deps)),
      connectorOnly,
      health: buildCapsuleHealth(deps, store, dbPath, capsule, connectorOnly),
      largeDocumentHealth: buildLargeDocumentHealth(
        store,
        capsule,
        resolveLargeDocumentPolicy(),
        capabilities,
      ),
      sources: loadSourceStats(store, capsule.id),
      parserDiagnostics: diagnostics.items,
      parserDiagnosticsTotal: diagnostics.total,
      parserDiagnosticsTruncated: diagnostics.total > diagnostics.items.length,
      ...replacementProgress(store, capsule.id),
      indexingJobs: jobs.items,
      indexingJobsTotal: jobs.total,
      indexingJobsTruncated: jobs.total > jobs.items.length,
    };
  });
}

function deleteActionResponse(input: {
  readonly capsuleId: string;
  readonly affectedCapsuleSetIds: readonly string[];
  readonly cleanupVerified: boolean;
}): RouteResult {
  return {
    status: 200,
    body: {
      ok: true,
      capsuleId: input.capsuleId,
      affectedCapsuleSetIds: input.affectedCapsuleSetIds,
      cleanupVerified: input.cleanupVerified,
    },
  };
}

function parseCapsuleId(ctx: RouteContext): KnowledgeCapsule["id"] {
  const capsuleId = ctx.params.capsuleId;
  if (capsuleId === undefined) {
    throw new InvalidRequest("Route parameter capsuleId is required.");
  }
  return capsuleId as KnowledgeCapsule["id"];
}

function parseSourceId(ctx: RouteContext): KnowledgeSourceId {
  const sourceId = ctx.params.sourceId;
  if (sourceId === undefined) {
    throw new InvalidRequest("Route parameter sourceId is required.");
  }
  return sourceId as KnowledgeSourceId;
}

function requireSafeDisplayText(field: string, value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0 || !isKnowledgePodEvidenceSafeText(trimmed)) {
    throw new InvalidRequest(`Field "${field}" must be an evidence-safe non-empty string.`);
  }
  return trimmed;
}

function safeOptionalDisplayText(field: string, value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new InvalidRequest(`Field "${field}" must be a string when provided.`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (!isKnowledgePodEvidenceSafeText(trimmed)) {
    throw new InvalidRequest(`Field "${field}" must be evidence-safe when provided.`);
  }
  return trimmed;
}

function requireEvidenceSafeDisplayText(field: string, value: string): string {
  const trimmed = requireSafeDisplayText(field, value);
  if (!isKnowledgePodEvidenceSafeText(trimmed)) {
    throw new InvalidRequest(`Field "${field}" must be an evidence-safe non-empty string.`);
  }
  return trimmed;
}

function safeOptionalEvidenceDisplayText(field: string, value: unknown): string | undefined {
  const trimmed = safeOptionalDisplayText(field, value);
  if (trimmed !== undefined && !isKnowledgePodEvidenceSafeText(trimmed)) {
    throw new InvalidRequest(`Field "${field}" must be evidence-safe when provided.`);
  }
  return trimmed;
}

function parseCreateCapsuleInput(body: Record<string, unknown>): {
  readonly displayName: string;
  readonly description?: string;
  readonly modelUsePolicy?: KnowledgePodModelUsePolicy;
} {
  if (typeof body.displayName !== "string") {
    throw new InvalidRequest('Field "displayName" must be a non-empty string.');
  }
  const displayName = requireSafeDisplayText("displayName", body.displayName);
  const description = safeOptionalDisplayText("description", body.description);
  const modelUsePolicy =
    body.modelUsePolicy === undefined ? undefined : parseModelUsePolicyPatch(body.modelUsePolicy);
  return {
    displayName,
    ...(description !== undefined ? { description } : {}),
    ...(modelUsePolicy !== undefined ? { modelUsePolicy } : {}),
  };
}

// Strip trailing "/" characters with a bounded scan instead of the unanchored `/\/+$/`: without a
// `^` anchor, that pattern retries the match at every position inside a long slash run whenever
// the string doesn't end in "/", which is quadratic in input length (SonarCloud S8786).
// Exported for the co-located regression test only — not part of the package's public surface
// (index.ts re-exports handlers by name and does not list this helper).

function embeddingProviderIdentity(provider: ModelProviderConfig): string {
  return `openai-compatible:${normalizedEndpointFingerprint(provider.baseUrl)}`;
}

function storedProviderMatchesConfiguredProvider(
  storedProvider: string,
  provider: ModelProviderConfig,
): boolean {
  return storedEmbeddingProviderMatches(storedProvider, embeddingProviderIdentity(provider));
}

// Issue #621 / #677: select the first provider whose resolved capability is embedding-capable.
// Falling back to a chat model creates capsules that can never index successfully.
export function selectEmbeddingModelId(
  config: EmbeddingSelectionConfig | null | undefined,
): string | undefined {
  return configuredEmbeddingModelIds(config)[0];
}

// ONE deterministic order for every consumer that binds a single embedding model — pod creation,
// full re-embed, repository semantic search and memory. It is the preference
// `selectConfiguredModel({ kind: "embedding" })` already applies (cheapest cost class first, the
// configured order breaking ties), so those surfaces can no longer bind different models on a
// gateway that lists several embedding engines. Array.prototype.sort is stable, and only providers
// whose resolved capability IS an embedding model take part: a chat model is never a fallback.
// An explicitly configured central embedding model (#4821) ranks ahead of every cost class, the
// same rule `selectConfiguredModel({ kind: "embedding" })` applies.
function embeddingRank(
  config: EmbeddingSelectionConfig,
  modelId: string,
  costClass: keyof typeof MODEL_COST_RANK,
): number {
  return config.retrieval?.embeddingModelId === modelId
    ? Number.NEGATIVE_INFINITY
    : MODEL_COST_RANK[costClass];
}

function preferredEmbeddingOrder<T extends { readonly modelId: string }>(
  config: EmbeddingSelectionConfig,
  providers: readonly T[],
): readonly T[] {
  const selected = config.retrieval?.embeddingModelId;
  if (selected !== undefined && config.modelsMissingCredentials?.includes(selected)) return [];
  return providers
    .flatMap((provider) => {
      const capability = configuredCapabilityForModel(config, provider.modelId);
      return capability?.kind === "embedding"
        ? [{ provider, rank: embeddingRank(config, provider.modelId, capability.costClass) }]
        : [];
    })
    .sort((left, right) => left.rank - right.rank)
    .map((entry) => entry.provider);
}

export function configuredEmbeddingModelIds(
  config: EmbeddingSelectionConfig | null | undefined,
): readonly string[] {
  if (config === undefined || config === null || config.providers.length === 0) return [];
  return preferredEmbeddingOrder(config, config.providers).map((provider) => provider.modelId);
}

// The ONE embedding model every Knowledge Pod question is embedded with (#4821): the first of the
// preferred order that also binds pod creation and full re-index. Retrieval refuses pods indexed
// with any other model.
export function centralEmbeddingModel(
  config: GatewayConfig | undefined,
): CentralEmbeddingModel | undefined {
  const provider = configuredEmbeddingProviders(config)[0];
  if (provider === undefined) return undefined;
  return { modelId: provider.modelId, provider: embeddingProviderIdentity(provider) };
}

const CENTRAL_MODEL_ADOPTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  category: "indexing",
  owner: "keiko-server",
  releaseImpact: "patch",
  failureClasses: ["embedding-migration"],
  op: "embedding-migration.model-adopted",
  emitter: "local-knowledge-handlers.adoptAndLogCentralEmbedding",
  fields: {
    modelIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 16 },
    // The store had no search model of its own before.
    firstAdoption: { type: "boolean", dataClass: "closed-enum", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  proofIds: ["embedding-migration.model-adopted.line"],
});

export function centralModelDigest(modelId: string): string {
  return createHash("sha256").update(modelId).digest("hex").slice(0, 16);
}

// Records the store's search model (#4821) and says so in the log when that changes what is stored.
function adoptAndLogCentralEmbedding(
  store: KnowledgeStore,
  configured: CentralEmbeddingModelRef,
  correlationId: string,
): CentralEmbeddingModelRef {
  const before = readActiveCentralEmbedding(store);
  const active = adoptActiveCentralEmbedding(store, configured);
  if (before?.modelId === active.modelId && before.provider === active.provider) return active;
  getServerLogger().info(
    activityLogEvent(
      CENTRAL_MODEL_ADOPTED_OPERATION,
      { correlationId },
      {
        modelIdDigest: centralModelDigest(active.modelId),
        firstAdoption: before === undefined,
        completeness: "complete",
        loss: "none",
      },
    ),
  );
  return active;
}

/** A management operation may record the first search model; it names the request that did. */
export interface ModelManagement {
  readonly correlationId: string | undefined;
}

// Pod management records the initial model. Questions resolve exactly the same identity without
// a write, even on an upgraded store. Configuration only names the target until cutover. If the
// active endpoint is no longer configured, the target guard refuses the retired indexes.
export function activeCentralEmbeddingProvider(
  config: GatewayConfig | undefined,
  store: KnowledgeStore,
  management?: ModelManagement,
): ModelProviderConfig | undefined {
  const providers = configuredEmbeddingProviders(config);
  const [target] = providers;
  if (target === undefined) return undefined;
  const configured = { modelId: target.modelId, provider: embeddingProviderIdentity(target) };
  const active =
    management === undefined
      ? resolveActiveCentralEmbedding(store, configured)
      : adoptAndLogCentralEmbedding(
          store,
          configured,
          correlationIdOrUnknown(management.correlationId),
        );
  return (
    providers.find(
      (provider) =>
        provider.modelId === active.modelId &&
        storedProviderMatchesConfiguredProvider(active.provider, provider),
    ) ?? target
  );
}

export function activeCentralEmbeddingModel(
  config: GatewayConfig | undefined,
  store: KnowledgeStore,
  management?: ModelManagement,
): CentralEmbeddingModel | undefined {
  const provider = activeCentralEmbeddingProvider(config, store, management);
  if (provider === undefined) return undefined;
  return { modelId: provider.modelId, provider: embeddingProviderIdentity(provider) };
}

/** For a run that writes a pod: which model the pod is asked with at the moment of a question. */
export function searchModelReader(
  currentConfig: () => GatewayConfig | undefined,
  store: KnowledgeStore,
): () => CentralEmbeddingModel | undefined {
  return () => activeCentralEmbeddingModel(currentConfig(), store);
}

const NO_EMBEDDING_FOR_NEW_PODS =
  "No configured embedding-capable model is available for new capsules. Configure the Model Gateway first.";
const ACTIVE_EMBEDDING_NOT_CONFIGURED =
  "The embedding model your Knowledge Pods were indexed with is no longer configured. Finish the embedding-model change in the Knowledge Pods hub before you add a pod.";

// A new pod binds the active central model only. While that model has left the configuration and the
// change to the new one is not finished, a new pod is refused: binding it to the new model early
// would split the pods across two embedding spaces until the change completes (#4821).
export function newPodEmbeddingProvider(
  config: GatewayConfig | undefined,
  store: KnowledgeStore,
  correlationId: string | undefined,
):
  | { readonly ok: true; readonly provider: ModelProviderConfig }
  | { readonly ok: false; readonly result: RouteResult } {
  const provider = activeCentralEmbeddingProvider(config, store, { correlationId });
  if (provider === undefined) return { ok: false, result: conflict(NO_EMBEDDING_FOR_NEW_PODS) };
  const active = readActiveCentralEmbedding(store);
  const bound =
    active === undefined ||
    (active.modelId === provider.modelId &&
      storedProviderMatchesConfiguredProvider(active.provider, provider));
  return bound
    ? { ok: true, provider }
    : { ok: false, result: conflict(ACTIVE_EMBEDDING_NOT_CONFIGURED) };
}

export function configuredEmbeddingProviders(
  config: GatewayConfig | undefined,
): readonly ModelProviderConfig[] {
  if (config === undefined || config.providers.length === 0) return [];
  return preferredEmbeddingOrder(config, config.providers);
}

function createCapsuleStorageReference(capsuleId: string): string {
  return `capsules/${capsuleId}`;
}

export async function verifiedNewCapsuleEmbeddingIdentity(
  deps: UiHandlerDeps,
  provider: ModelProviderConfig,
): Promise<
  | { readonly ok: true; readonly identity: KnowledgeCapsule["embeddingModelIdentity"] }
  | { readonly ok: false; readonly result: RouteResult }
> {
  const adapter = localKnowledgeEmbeddingAdapterForProvider(deps, provider);
  try {
    const result = await verifyEmbeddingCapability(adapter, {
      modelId: provider.modelId,
      provider: embeddingProviderIdentity(provider),
      vectorMetric: "cosine",
      includeSpaceFingerprint: true,
      timeoutMs: provider.timeoutMs,
    });
    if (result.ok) {
      return { ok: true, identity: result.identity };
    }
    return { ok: false, result: conflict(result.safeMessage) };
  } catch {
    return {
      ok: false,
      result: conflict("embedding capability preflight failed before capsule creation"),
    };
  }
}

// Exported for non-interactive ingestion services such as Atlassian sync and HTML manuals. Those
// services immediately ingest content, so they verify the full identity before creating their pod.
// Interactive local drafts use a provider-I/O-free provisional identity and run this verification
// immediately before their first indexing job.
// A new pod binds the ONE active central embedding model (#4821), proven by its own preflight. There
// is no fallback to another configured embedding model: a pod bound to a model other than the
// central one could never answer alongside the others, so an unhealthy central model refuses.
export async function resolveNewCapsuleEmbeddingIdentity(
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  correlationId: string | undefined,
): Promise<
  | { readonly ok: true; readonly identity: KnowledgeCapsule["embeddingModelIdentity"] }
  | { readonly ok: false; readonly result: RouteResult }
> {
  for (;;) {
    const chosen = newPodEmbeddingProvider(currentGatewayConfig(deps), store, correlationId);
    if (!chosen.ok) return chosen;
    const verified = await verifiedNewCapsuleEmbeddingIdentity(deps, chosen.provider); // NOSONAR typescript:S9382 -- checked again only when the model changed meanwhile
    // The search model can change while the check runs. A pod created on the earlier model would be
    // refused by every question until it is processed again, so the new model is checked instead.
    if (!verified.ok || !newPodModelChanged(deps, store, chosen.provider, correlationId))
      return verified;
  }
}

function newPodModelChanged(
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  checked: ModelProviderConfig,
  correlationId: string | undefined,
): boolean {
  const now = newPodEmbeddingProvider(currentGatewayConfig(deps), store, correlationId);
  return (
    !now.ok ||
    now.provider.modelId !== checked.modelId ||
    embeddingProviderIdentity(now.provider) !== embeddingProviderIdentity(checked)
  );
}

export function latestRunningJobId(
  store: ReturnType<typeof openKnowledgeStore>,
  capsuleId: KnowledgeCapsule["id"],
): string | undefined {
  const row = store._internal.db
    .prepare(
      [
        "SELECT id",
        "FROM indexing_jobs",
        "WHERE capsule_id = :c AND status = 'running'",
        "ORDER BY started_at DESC, id DESC",
        "LIMIT 1",
      ].join(" "),
    )
    .get({ c: capsuleId }) as { readonly id: string } | undefined;
  return row?.id;
}

function requestRunningJobCancellation(
  store: ReturnType<typeof openKnowledgeStore>,
  capsuleId: KnowledgeCapsule["id"],
): boolean {
  const jobId = latestRunningJobId(store, capsuleId);
  if (jobId === undefined) {
    return false;
  }
  store._internal.db
    .prepare(
      "UPDATE indexing_jobs SET cancellation_requested = 1 WHERE id = :id AND capsule_id = :c",
    )
    .run({ id: jobId, c: capsuleId });
  localKnowledgeIndexingRegistry.cancel(String(capsuleId));
  return true;
}

function emptyCapsuleIndexingConflict(): RouteResult {
  return conflict("Attach at least one source to this capsule before indexing it.");
}

function assertScopeShape(scope: KnowledgeSourceScope): void {
  const result = validateKnowledgeSourceScope(scope);
  if (result.ok) return;
  throw new InvalidRequest(result.errors.join(" "));
}

function disconnectCapsuleSources(
  store: ReturnType<typeof openKnowledgeStore>,
  capsuleId: KnowledgeCapsule["id"],
): void {
  const auditSink = createSqliteAuditSink(store);
  const sources = listCapsuleSources(store, capsuleId);
  const interruptedJobId = latestRunningJobId(store, capsuleId);
  for (const source of sources) {
    assertScopeShape(source.scope);
    removeSourceFromCapsule(store, capsuleId, source.id, auditSink, {
      keepConnectorApproval: true,
      interruptedJobId,
    });
  }
  updateCapsuleState(store, capsuleId, "draft");
}

function isForcedReindex(request: CapsuleReindexRequest): boolean {
  return (
    request.mode === "full-reembed" || request.mode === "full-rebuild" || request.force === true
  );
}

// LK-001 (Epic #189): job-cancelled is a distinct terminal kind. Callers must surface it
// as 409, not 200, so the UI never reads a cancelled run as a successful one.
type IndexingTerminal =
  | {
      readonly kind: "job-completed";
      readonly jobId: string;
      readonly result: { readonly failedDocuments: number };
    }
  | { readonly kind: "job-cancelled"; readonly jobId: string }
  | {
      readonly kind: "job-failed";
      readonly jobId: string;
      readonly error: { readonly code: string };
    };

interface RunCapsuleIndexingJobOptions {
  // The provider the HANDLER already resolved (exact or alias-repaired). Threading it through
  // keeps ONE resolution point: re-deriving it here with the strict configured-modelId lookup
  // diverged for gateways whose served model name differs from the configured id (LiteLLM
  // aliases) — the alias-repaired capsule stores the served name, the strict lookup missed it,
  // and indexing died as a silent job-failed with an empty jobId, no job row, no diagnostics.
  readonly provider: ModelProviderConfig;
  // The signal of the admission (`admitIndexingRun`); whoever was admitted also ends it.
  readonly signal: AbortSignal;
  readonly mode: CapsuleReindexMode | undefined;
  // O2-GAP-1 (Epic #189): reindex callers can request a full re-embed when the embedding
  // model has rotated. Start-indexing keeps force=false so a first-pass run never wipes
  // a partially-built index.
  readonly force: boolean;
  readonly replacement?: PodModelReplacement | undefined;
  readonly resumeJob?: IndexingJobRecord | undefined;
  // The reindex request's id, or the detached launch's: a repository pod that waits for an earlier
  // refresh logs its wait under it.
  readonly correlationId?: string | undefined;
  // Pre-generated job id so the detached start route can answer 202 with the id its job WILL
  // persist (the orchestrator's first idSource() call becomes the job id). Standard path only —
  // repository pods mint their id inside refreshRepositoryPod.
  readonly jobId?: string | undefined;
}

// The orchestrator's first idSource() call becomes the job id; every later call mints vector
// and diagnostic ids as usual.
function firstCallIdSource(firstId: string): () => string {
  let first = true;
  return (): string => {
    if (first) {
      first = false;
      return firstId;
    }
    return randomUUID();
  };
}

type IndexingSourceSelection =
  | { readonly shouldRun: true; readonly sourceIds?: readonly KnowledgeSourceId[] }
  | { readonly shouldRun: false };

function resolveIndexingSourceSelection(
  store: ReturnType<typeof openKnowledgeStore>,
  capsule: KnowledgeCapsule,
  options: RunCapsuleIndexingJobOptions,
): IndexingSourceSelection {
  if (options.resumeJob !== undefined) {
    return { shouldRun: true, sourceIds: options.resumeJob.sourceIds };
  }
  if (options.mode !== "repair-failed") {
    return { shouldRun: true };
  }
  const sourceIds = sourceIdsToRepair(store, capsule.id);
  if (sourceIds.length > 0) return { shouldRun: true, sourceIds };
  // Nothing failed, but a pod on an earlier search model still has to be moved to answer again.
  return { shouldRun: options.replacement !== undefined };
}

// LK-001 (Epic #189): both the start and refresh handlers map a terminal IndexingTerminal
// to the same response — cancelled → 409 cancelled, stopped by a changed search model → 409 with
// the run's own code (nothing failed: the pod is processed again), failed → 409 failed-message,
// any other (completed or absent) → 200 ok. Extracted so each handler stays under the
// 50-LOC per-function ceiling.
function indexingCompletionResponse(
  capsuleId: KnowledgeCapsule["id"],
  terminal: IndexingTerminal | undefined,
  failedMessage: string,
): RouteResult {
  if (terminal?.kind === "job-cancelled") {
    return indexingConflict(
      "indexing-cancelled",
      "Indexing job was cancelled.",
      capsuleId,
      terminal.jobId,
    );
  }
  if (terminal?.kind === "job-failed") {
    const changed = searchModelChangedCode(terminal.error.code);
    return changed === undefined
      ? conflict(failedMessage)
      : indexingConflict(
          changed,
          "The search model changed while the capsule was being processed. Process it again.",
          capsuleId,
          terminal.jobId,
        );
  }
  return actionResponse(capsuleId);
}

function runningIndexingJobConflict(
  capsuleId: KnowledgeCapsule["id"],
  runningJobId: string,
): RouteResult {
  return indexingConflict(
    "indexing-already-running",
    "An indexing job is already running for this capsule.",
    capsuleId,
    runningJobId,
  );
}

function requestedResumeJob(
  store: ReturnType<typeof openKnowledgeStore>,
  capsule: KnowledgeCapsule,
  requestedJobId: string,
  recovery: IndexingRecoveryCandidate | undefined,
): IndexingJobRecord | undefined {
  if (
    recovery?.state !== "resumable" ||
    recovery.job.id !== requestedJobId ||
    recovery.job.sourceIds.length === 0
  ) {
    return undefined;
  }
  const attachedSourceIds = new Set(
    listCapsuleSources(store, capsule.id).map((source) => String(source.id)),
  );
  return recovery.job.sourceIds.every((sourceId) => attachedSourceIds.has(String(sourceId)))
    ? recovery.job
    : undefined;
}

function unavailableResumeJobConflict(): RouteResult {
  return conflict("The requested resumable indexing job is no longer available.");
}

// Why no model can process a pod now. An open change of the search model is a conflict that the person
// ends by finishing or repeating the change; a missing or unanswering model is a different problem.
type ProcessingModelRefusal =
  "no-embedding-capable-model" | "search-model-change-open" | "embedding-preflight-failed";

interface UnresolvedProcessingModel {
  readonly ok: false;
  readonly reason: ProcessingModelRefusal;
  readonly message: string;
}

type ReindexProviderResolution =
  | { readonly ok: true; readonly resolved: ResolvedCapsuleEmbeddingProvider }
  | UnresolvedProcessingModel;

// Only the open change has a code of its own: the interface asks the person to wait for its end
// instead of showing a failure.
function processingModelConflict({ reason, message }: UnresolvedProcessingModel): RouteResult {
  return reason === "search-model-change-open" ? conflict(message, reason) : conflict(message);
}

// The same model and endpoint can start to answer with other vectors. Only an earlier run can tell; the
// recorded names still match. A run that keeps the pod's old identity would end the same way again,
// and so would every run after it until one succeeds: a move that was stopped changed nothing.
function stoppedByChangedSpace(store: KnowledgeStore, capsule: KnowledgeCapsule): boolean {
  const row = store._internal.db
    .prepare(
      [
        "SELECT 1 AS found FROM indexing_jobs AS stopped",
        "WHERE stopped.capsule_id = :c",
        "  AND stopped.last_error_code = 'INCOMPATIBLE_EMBEDDING_IDENTITY'",
        "  AND NOT EXISTS (SELECT 1 FROM indexing_jobs AS later",
        "    WHERE later.capsule_id = :c AND later.status = 'succeeded'",
        "      AND later.started_at >= stopped.started_at)",
        "LIMIT 1",
      ].join(" "),
    )
    .get({ c: String(capsule.id) });
  return row !== undefined;
}

const NO_PROCESSING_MODEL_MESSAGES = {
  refreshing:
    "No configured embedding-capable model matches this capsule. Update the Model Gateway configuration before refreshing it.",
  indexing:
    "No configured embedding-capable model matches this capsule. Update the Model Gateway configuration before indexing it.",
} as const;

/**
 * The model a pod is processed with, whoever asks for it. A pod whose model is not the central one
 * answers no question, so processing it again moves it onto the central model; keeping its earlier
 * one would end in the same "needs processing" the person just acted on (#4885).
 */
export async function resolveProcessingModel(
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  capsule: KnowledgeCapsule,
  purpose: keyof typeof NO_PROCESSING_MODEL_MESSAGES,
  correlationId: string | undefined,
): Promise<ReindexProviderResolution> {
  const resolved = await resolveIndexingProviderForCapsule(deps, store, capsule);
  if (
    resolved !== undefined &&
    !stoppedByChangedSpace(store, capsule) &&
    embeddingCompatibility(deps, resolved.capsule, store).status !== "incompatible"
  ) {
    return { ok: true, resolved };
  }
  if (forceReembedProviderForCapsule(deps, store, correlationId) !== undefined) {
    return resolveFullReindexModel(deps, store, capsule, correlationId);
  }
  return {
    ok: false,
    reason: "no-embedding-capable-model",
    message: NO_PROCESSING_MODEL_MESSAGES[purpose],
  };
}

function envFlagEnabled(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

function envPositiveInt(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!/^\d+$/u.test(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function resolveContextualRetrievalModelId(
  deps: UiHandlerDeps,
  config: GatewayConfig | undefined,
  requestedModelId?: string,
): string | undefined {
  const configured = requestedModelId ?? deps.env.KEIKO_LOCAL_KNOWLEDGE_CONTEXT_MODEL_ID?.trim();
  if (configured !== undefined && configured.length > 0) {
    return configured;
  }
  return config === undefined ? undefined : fallbackContextModelId(deps, config);
}

// Fallback context-model election for contextual retrieval (2026-08 field review). The old
// pure-costClass selection let a mode-less special-purpose id FIRST in the configured list (the
// customer's OCR model) become the context model by position: warm, it "succeeds" and prefixes
// every chunk with OCR garbage that pollutes the embedding space until a full re-index. Reuse
// the shared tier-walk election: readiness is preferred only WITHIN a rank tier, so a verified
// special-purpose model can never outrank an unprobed declared chat model (#3220 semantics).
// The stable cost pre-sort keeps the old economy inside each tier — electConversationDefault
// re-sorts by rank stably, so equal-rank candidates stay cheapest-first, configured order last.
function fallbackContextModelId(deps: UiHandlerDeps, config: GatewayConfig): string | undefined {
  const byCost = [...listConfiguredCapabilities(config)]
    .filter((capability) => capability.kind === "chat")
    .sort((a, b) => MODEL_COST_RANK[a.costClass] - MODEL_COST_RANK[b.costClass]);
  return electConversationDefault(byCost, (capability) =>
    currentConversationReadinessPresentation(deps, capability.id),
  )?.id;
}

function contextModelCanChat(
  config: GatewayConfig | undefined,
  modelId: string | undefined,
): boolean {
  if (config === undefined || modelId === undefined) return false;
  return findConfiguredCapability(config, modelId)?.kind === "chat";
}

function envContextualRetrievalSettings(
  deps: UiHandlerDeps,
): CapsuleContextualRetrievalSettings | undefined {
  if (!envFlagEnabled(deps.env.KEIKO_LOCAL_KNOWLEDGE_CONTEXTUAL_RETRIEVAL)) {
    return undefined;
  }
  return {
    enabled: true,
    ...(envFlagEnabled(deps.env.KEIKO_LOCAL_KNOWLEDGE_CONTEXT_STRICT) ? { strict: true } : {}),
  };
}

function contextualRetrievalChatGateway(
  deps: UiHandlerDeps,
  config: GatewayConfig | undefined,
  modelId: string | undefined,
): NonNullable<ContextualRetrievalOptions["chatGateway"]> | undefined {
  if (config === undefined || modelId === undefined || !contextModelCanChat(config, modelId)) {
    return undefined;
  }
  return deps.localKnowledgeContextualRetrievalChatGateway ?? currentGateway(deps);
}

function contextualRetrievalMaxContextChars(
  deps: UiHandlerDeps,
  settings: CapsuleContextualRetrievalSettings,
): number | undefined {
  return (
    settings.maxContextChars ?? envPositiveInt(deps.env.KEIKO_LOCAL_KNOWLEDGE_CONTEXT_MAX_CHARS)
  );
}

function contextualRetrievalDocumentContextMaxChars(
  deps: UiHandlerDeps,
  settings: CapsuleContextualRetrievalSettings,
): number | undefined {
  return (
    settings.documentContextMaxChars ??
    envPositiveInt(deps.env.KEIKO_LOCAL_KNOWLEDGE_CONTEXT_DOCUMENT_MAX_CHARS)
  );
}

function contextualRetrievalStrict(
  deps: UiHandlerDeps,
  settings: CapsuleContextualRetrievalSettings,
): boolean {
  return settings.strict ?? envFlagEnabled(deps.env.KEIKO_LOCAL_KNOWLEDGE_CONTEXT_STRICT);
}

function applyContextualRetrievalOptionFields(
  options: MutableContextualRetrievalOptions,
  settings: CapsuleContextualRetrievalSettings,
  resolved: ResolvedContextualRetrievalOptionFields,
): void {
  if (resolved.chatGateway !== undefined) {
    options.chatGateway = resolved.chatGateway;
  }
  if (resolved.modelId !== undefined) {
    options.modelId = resolved.modelId;
  }
  if (settings.promptVersion !== undefined) {
    options.promptVersion = settings.promptVersion;
  }
  if (resolved.strict) {
    options.strict = true;
  }
  if (resolved.maxContextChars !== undefined) {
    options.maxContextChars = resolved.maxContextChars;
  }
  if (resolved.documentContextMaxChars !== undefined) {
    options.documentContextMaxChars = resolved.documentContextMaxChars;
  }
}

function resolveContextualRetrievalOptionFields(
  deps: UiHandlerDeps,
  settings: CapsuleContextualRetrievalSettings,
  config: GatewayConfig | undefined,
  modelId: string | undefined,
): ResolvedContextualRetrievalOptionFields {
  const resolved: {
    chatGateway?: NonNullable<ContextualRetrievalOptions["chatGateway"]>;
    modelId?: string;
    maxContextChars?: number;
    documentContextMaxChars?: number;
    strict: boolean;
  } = { strict: contextualRetrievalStrict(deps, settings) };
  const chatGateway = contextualRetrievalChatGateway(deps, config, modelId);
  const maxContextChars = contextualRetrievalMaxContextChars(deps, settings);
  const documentContextMaxChars = contextualRetrievalDocumentContextMaxChars(deps, settings);
  if (modelId !== undefined) {
    resolved.modelId = modelId;
  }
  if (chatGateway !== undefined) {
    resolved.chatGateway = chatGateway;
  }
  if (maxContextChars !== undefined) {
    resolved.maxContextChars = maxContextChars;
  }
  if (documentContextMaxChars !== undefined) {
    resolved.documentContextMaxChars = documentContextMaxChars;
  }
  return resolved;
}

function localKnowledgeContextualRetrievalOptionsForSettings(
  deps: UiHandlerDeps,
  settings: CapsuleContextualRetrievalSettings,
): ContextualRetrievalOptions | undefined {
  if (!settings.enabled) return undefined;
  const config = currentGatewayConfig(deps);
  const modelId = resolveContextualRetrievalModelId(deps, config, settings.modelId);
  const options: MutableContextualRetrievalOptions = { enabled: true };
  const resolved = resolveContextualRetrievalOptionFields(deps, settings, config, modelId);
  applyContextualRetrievalOptionFields(options, settings, resolved);
  return options;
}

function localKnowledgeContextualRetrievalOptions(
  deps: UiHandlerDeps,
  capsule: KnowledgeCapsule,
): ContextualRetrievalOptions | undefined {
  const settings = capsule.contextualRetrieval ?? envContextualRetrievalSettings(deps);
  return settings === undefined
    ? undefined
    : localKnowledgeContextualRetrievalOptionsForSettings(deps, settings);
}

interface BuildIndexingOptionsInput {
  readonly deps: UiHandlerDeps;
  readonly store: ReturnType<typeof openKnowledgeStore>;
  readonly capsule: KnowledgeCapsule;
  readonly adapter: OpenAIEmbeddingAdapter;
  readonly embeddingPreflightCacheScope: object;
  readonly options: RunCapsuleIndexingJobOptions;
  readonly sourceSelection: IndexingSourceSelection;
  readonly ocrAdapter: OcrAdapter;
  readonly extractionCapabilities: ExtractionCapabilityAvailability;
  readonly signal: AbortSignal;
}

// Operator-raisable discovery bounds (2026-08 field review): the built-in 5,000-file default
// used to be an unraisable hard ceiling, so a larger corpus silently indexed only its first
// walk-ordered slice. The orchestrator still clamps these to its runaway backstops.
function operatorDiscoveryOptions(
  deps: UiHandlerDeps,
): Parameters<typeof runIndexingJob>[0]["discoveryOptions"] {
  const maxFiles = envPositiveInt(deps.env.KEIKO_LOCAL_KNOWLEDGE_MAX_DISCOVERY_FILES);
  const maxDepth = envPositiveInt(deps.env.KEIKO_LOCAL_KNOWLEDGE_MAX_DISCOVERY_DEPTH);
  if (maxFiles === undefined && maxDepth === undefined) return undefined;
  return {
    maxFiles: maxFiles ?? DEFAULT_DISCOVERY_OPTIONS.maxFiles,
    maxDepth: maxDepth ?? DEFAULT_DISCOVERY_OPTIONS.maxDepth,
  };
}

// A full re-embed, and a run that only catches up, renew the vectors of the stored text; every other
// full re-index also extracts and chunks each document again.
// The model the pod is moved onto, and the one its questions are asked with meanwhile.
function searchModelOptions({
  deps,
  store,
  options,
}: Pick<BuildIndexingOptionsInput, "deps" | "store" | "options">): Pick<
  Parameters<typeof runIndexingJob>[0],
  "replacementIdentity" | "searchModel"
> {
  const { replacement } = options;
  const reembedOnly = options.mode === "full-reembed" || !options.force;
  return {
    searchModel: searchModelReader(() => currentGatewayConfig(deps), store),
    ...(replacement === undefined ? {} : { replacementIdentity: { ...replacement, reembedOnly } }),
  };
}

function buildIndexingOptions(
  input: BuildIndexingOptionsInput,
): Parameters<typeof runIndexingJob>[0] {
  const {
    deps,
    store,
    capsule,
    adapter,
    embeddingPreflightCacheScope,
    options,
    sourceSelection,
    ocrAdapter,
    extractionCapabilities,
    signal,
  } = input;
  const contextualRetrieval = localKnowledgeContextualRetrievalOptions(deps, capsule);
  const discoveryOptions = operatorDiscoveryOptions(deps);
  return {
    capsuleId: capsule.id,
    ...(sourceSelection.shouldRun && sourceSelection.sourceIds !== undefined
      ? { sourceIds: sourceSelection.sourceIds }
      : {}),
    parserRegistry: createDefaultParserRegistry({ ocrAdapter }),
    workspaceFs: nodeWorkspaceFs,
    embeddingAdapter: adapter,
    embeddingPreflightCacheScope,
    auditSink: createSqliteAuditSink(store),
    // The orchestrator's own activity log. The `IndexingEvent` stream this route already consumes
    // reports STATE changes ("document 0 of 1"); it cannot report why a state stopped changing.
    // The sink carries exactly that: which embedding transport was chosen, every retry and
    // backoff, an absorbed partial batch, a fail-closed identity rejection.
    logSink: processServerLogSink(),
    store,
    force: options.force,
    ...searchModelOptions(input),
    ...(options.jobId !== undefined ? { idSource: firstCallIdSource(options.jobId) } : {}),
    ...(discoveryOptions !== undefined ? { discoveryOptions } : {}),
    ...(contextualRetrieval !== undefined ? { contextualRetrieval } : {}),
    largeDocumentPolicy: resolveLargeDocumentPolicy(),
    extractionCapabilities,
    progressiveExtractors: localKnowledgeProgressiveExtractors(ocrAdapter, extractionCapabilities),
    ...(options.mode === "resume" ? { resume: true } : {}),
    signal,
  };
}

// A capsule whose only source is repository-scoped IS a repository pod (Issue #2569, ADR-0152 D8).
// It runs the same discovery, parser, chunker, lexical/vector and embedding lanes as every other
// capsule, but it has to be driven through `refreshRepositoryPod` rather than `runIndexingJob`
// directly: the pod wrapper is what carries the git-blob fingerprint baseline, the incremental
// unchanged-skip, the applied/unapplied run record and the atomic baseline commit. Sending it down
// the generic path would still index the repository correctly — and would silently discard exactly
// the incremental behaviour the M2 substrate was built for, re-embedding every file on every
// refresh. Mixed-source capsules keep the generic path; the pod owns a whole capsule or nothing.
function repositoryPodSourceId(
  store: ReturnType<typeof openKnowledgeStore>,
  capsule: KnowledgeCapsule,
): KnowledgeSourceId | undefined {
  const sources = listCapsuleSources(store, capsule.id);
  const only = sources[0];
  if (sources.length !== 1 || only === undefined) return undefined;
  return only.scope.kind === "repository" ? only.id : undefined;
}

interface RunRepositoryPodIndexingJobInput {
  readonly deps: UiHandlerDeps;
  readonly store: ReturnType<typeof openKnowledgeStore>;
  readonly capsule: KnowledgeCapsule;
  readonly sourceId: KnowledgeSourceId;
  readonly adapter: OpenAIEmbeddingAdapter;
  readonly embeddingPreflightCacheScope: object;
  readonly ocrAdapter: OcrAdapter;
  readonly signal: AbortSignal;
  readonly resumedJobId?: string | undefined;
  readonly options: RunCapsuleIndexingJobOptions;
}

function supersedeResumedJob(
  store: ReturnType<typeof openKnowledgeStore>,
  resumedJobId: string | undefined,
  replacementJobId: string,
): void {
  if (resumedJobId === undefined || resumedJobId === replacementJobId) return;
  store._internal.db
    .prepare(
      [
        "UPDATE indexing_jobs SET",
        "status = 'failed', finished_at = :finished_at,",
        "last_error_code = 'INDEXING_RESUMED',",
        "last_error_message = 'Indexing continued in a replacement run.'",
        "WHERE id = :id AND status = 'running'",
      ].join(" "),
    )
    .run({ id: resumedJobId, finished_at: store._internal.now() });
}

async function runRepositoryPodIndexingJob(
  input: RunRepositoryPodIndexingJobInput,
): Promise<IndexingTerminal | undefined> {
  const {
    deps,
    store,
    capsule,
    sourceId,
    adapter,
    embeddingPreflightCacheScope,
    ocrAdapter,
    signal,
    resumedJobId,
    options,
  } = input;
  let terminal: IndexingTerminal | undefined;
  // The capsule setting is resolved through the SAME helper the folder path uses
  // (`localKnowledgeContextualRetrievalOptions`), so a repository pod honours every
  // contextualRetrieval field a folder pod honours — Issue #2633 parity gap.
  const contextualRetrieval = localKnowledgeContextualRetrievalOptions(deps, capsule);
  await refreshRepositoryPod({
    ...(options.correlationId === undefined ? {} : { correlationId: options.correlationId }),
    store,
    capsuleId: capsule.id,
    sourceId,
    parserRegistry: createDefaultParserRegistry({ ocrAdapter }),
    embeddingAdapter: adapter,
    embeddingPreflightCacheScope,
    workspaceFs: nodeWorkspaceFs,
    auditSink: createSqliteAuditSink(store),
    // Same sink the folder lane gets from buildIndexingOptions. Without it a repository pod
    // indexes through the identical orchestrator and writes not one line — the exact shape of
    // the field incident this instrumentation exists for.
    logSink: processServerLogSink(),
    signal,
    force: options.force,
    ...searchModelOptions(input),
    ...(contextualRetrieval === undefined ? {} : { contextualRetrieval }),
    onIndexEvent: (event) => {
      if (event.kind === "job-started") {
        supersedeResumedJob(store, resumedJobId, event.jobId);
        localKnowledgeIndexingRegistry.attachJobId(String(capsule.id), event.jobId);
      }
      if (
        event.kind === "job-completed" ||
        event.kind === "job-failed" ||
        event.kind === "job-cancelled"
      ) {
        terminal = event;
      }
    },
  });
  return terminal;
}

async function consumeCapsuleIndexingEvents(
  store: ReturnType<typeof openKnowledgeStore>,
  capsuleId: KnowledgeCapsuleId,
  events: ReturnType<typeof runIndexingJob>,
  resumedJobId?: string,
): Promise<IndexingTerminal | undefined> {
  let terminal: IndexingTerminal | undefined;
  for await (const event of events) {
    if (event.kind === "job-started") {
      supersedeResumedJob(store, resumedJobId, event.jobId);
      localKnowledgeIndexingRegistry.attachJobId(String(capsuleId), event.jobId);
    }
    if (
      event.kind === "job-completed" ||
      event.kind === "job-failed" ||
      event.kind === "job-cancelled"
    ) {
      terminal = event;
    }
  }
  return terminal;
}

// Scope the wait to this Pod's indexing requests. Answering and capability checks share the
// provider but cannot make the row say that indexing is waiting for it.
function indexingAdapter(
  capsuleId: KnowledgeCapsuleId,
  adapter: OpenAIEmbeddingAdapter,
): OpenAIEmbeddingAdapter {
  const { requestBatch } = adapter;
  const track = <T>(send: () => Promise<T>): Promise<T> =>
    localKnowledgeIndexingRegistry.duringEmbedding(capsuleId, send);
  return {
    ...adapter,
    request: (request) => track(() => adapter.request(request)),
    ...(requestBatch === undefined
      ? {}
      : {
          requestBatch: (request: OpenAIEmbeddingBatchRequest) =>
            track(() => requestBatch(request)),
        }),
  };
}

async function runCapsuleIndexingJob(
  deps: UiHandlerDeps,
  store: ReturnType<typeof openKnowledgeStore>,
  capsule: KnowledgeCapsule,
  options: RunCapsuleIndexingJobOptions,
): Promise<IndexingTerminal | undefined> {
  const provider = options.provider;
  canonicalizeCapsuleSourceRoots(store, capsule, undefined);
  const adapter = indexingAdapter(
    capsule.id,
    localKnowledgeEmbeddingAdapterForProvider(deps, provider),
  );
  const embeddingPreflightCacheScope = embeddingPreflightCacheScopeForProvider(deps, provider);
  const sourceSelection = resolveIndexingSourceSelection(store, capsule, options);
  if (!sourceSelection.shouldRun) {
    return undefined;
  }
  const ocrAdapter = localKnowledgeOcrAdapter(deps);
  return await dispatchCapsuleIndexingJob({
    deps,
    store,
    capsule,
    options,
    sourceSelection,
    adapter,
    embeddingPreflightCacheScope,
    ocrAdapter,
  });
}

interface CapsuleIndexingDispatch {
  readonly deps: UiHandlerDeps;
  readonly store: ReturnType<typeof openKnowledgeStore>;
  readonly capsule: KnowledgeCapsule;
  readonly options: RunCapsuleIndexingJobOptions;
  readonly sourceSelection: IndexingSourceSelection;
  readonly adapter: OpenAIEmbeddingAdapter;
  readonly embeddingPreflightCacheScope: object;
  readonly ocrAdapter: OcrAdapter;
}

async function dispatchCapsuleIndexingJob(
  input: CapsuleIndexingDispatch,
): Promise<IndexingTerminal | undefined> {
  const {
    deps,
    store,
    capsule,
    options,
    sourceSelection,
    adapter,
    embeddingPreflightCacheScope,
    ocrAdapter,
  } = input;
  const { signal } = options;
  const podSourceId = repositoryPodSourceId(store, capsule);
  if (podSourceId !== undefined) {
    return await runRepositoryPodIndexingJob({
      deps,
      store,
      capsule,
      sourceId: podSourceId,
      adapter,
      embeddingPreflightCacheScope,
      ocrAdapter,
      signal,
      options,
      ...(options.resumeJob !== undefined ? { resumedJobId: options.resumeJob.id } : {}),
    });
  }
  const extractionCapabilities = await localKnowledgeExtractionCapabilitiesFor(ocrAdapter);
  return await consumeCapsuleIndexingEvents(
    input.store,
    capsule.id,
    runIndexingJob(
      buildIndexingOptions({
        deps,
        store,
        capsule,
        adapter,
        embeddingPreflightCacheScope,
        options,
        sourceSelection,
        ocrAdapter,
        extractionCapabilities,
        signal,
      }),
    ),
    options.resumeJob?.id,
  );
}

// `pending` documents have no finished index either: a move onto another search model dropped it, or
// the run was stopped before they were read to the end.
function sourceIdsToRepair(
  store: ReturnType<typeof openKnowledgeStore>,
  capsuleId: KnowledgeCapsule["id"],
): readonly KnowledgeSourceId[] {
  const rows = store._internal.db
    .prepare(
      [
        "SELECT DISTINCT source_id",
        "FROM documents",
        "WHERE capsule_id = :c AND status IN ('failed', 'pending') AND source_id IS NOT NULL",
        "ORDER BY source_id ASC",
      ].join(" "),
    )
    .all({ c: capsuleId }) as unknown as readonly FailedSourceIdRow[];
  return rows.map((row) => row.source_id as KnowledgeSourceId);
}

function listValidatedKnowledgePodSummaries(
  store: ReturnType<typeof openKnowledgeStore>,
  kind?: KnowledgePodSummaryKind,
): readonly KnowledgePodSummary[] {
  // Pass the kind down so the projection only materializes the requested collection: a corrupt
  // capsule of one kind must not fail-close the listing of the other kind.
  return listKnowledgePodSummaries(store, kind).map((summary) => {
    const validation = validateKnowledgePodSummary(summary);
    if (!validation.ok) {
      throw new KnowledgeStoreError("Knowledge Pod summary validation failed.");
    }
    return validation.value;
  });
}

// The projection reads the store alone and compares a pod's model with itself. Whether that model is
// still the central one is known here, by the same rule the pod's own page uses: a pod left behind by
// a search-model change refuses questions, so the list must not call it ready. A set says so when any
// of its pods is left behind: the others still answer, and the person sees what is missing. When all
// of them are, a set that looked usable answers nothing either; any other state it has stays. Only the pods the summaries name are read: an
// unreadable pod elsewhere must not fail the list.
function withSearchModelState(
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  summaries: readonly KnowledgePodSummary[],
): readonly KnowledgePodSummary[] {
  const named = new Set(summaries.flatMap((summary) => summary.compatibility.capsuleIds));
  const refused = new Map(
    [...named].flatMap((id) => {
      const capsule = getCapsule(store, id);
      if (capsule === undefined) return [];
      const compatibility = embeddingCompatibility(deps, capsule, store);
      return compatibility.status === "incompatible" ? [[id, compatibility] as const] : [];
    }),
  );
  return summaries.map((summary) => {
    const { capsuleIds } = summary.compatibility;
    const refusedPod = capsuleIds.find((id) => refused.has(id));
    const compatibility = refusedPod === undefined ? undefined : refused.get(refusedPod);
    if (compatibility === undefined) return summary;
    const setAnswersNothing =
      summary.kind === "pod-set" &&
      (summary.readiness === "ready" || summary.readiness === "degraded") &&
      capsuleIds.every((id) => refused.has(id));
    return {
      ...summary,
      ...(setAnswersNothing ? { readiness: "stale" as const } : {}),
      retrieval: {
        ...summary.retrieval,
        embeddingCompatibilityStatus: "incompatible",
        embeddingCompatibilityReason:
          compatibility.reason === "gateway-provider-mismatch"
            ? "provider-mismatch"
            : "model-mismatch",
        reindexRecommended: true,
        queryEmbeddingAllowed: false,
      },
    };
  });
}

function shouldIncludeKnowledgePods(ctx: RouteContext): boolean {
  const value =
    ctx.url.searchParams.get("includeKnowledgePods") ?? ctx.url.searchParams.get("knowledgePods");
  return value === "1" || value === "true";
}

function knowledgePodDisplayNames(
  summaries: readonly KnowledgePodSummary[],
  kind: KnowledgePodSummaryKind,
): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const summary of summaries) {
    if (summary.kind === kind) names.set(String(summary.id), summary.displayName);
  }
  return names;
}

function redactCapsuleListForKnowledgePods(
  capsules: readonly LocalKnowledgeCapsuleListEntry[],
  summaries: readonly KnowledgePodSummary[],
): readonly LocalKnowledgeCapsuleListEntry[] {
  const names = knowledgePodDisplayNames(summaries, "pod");
  return capsules.map((capsule) => ({
    ...capsule,
    displayName: names.get(String(capsule.id)) ?? "Knowledge Pod",
  }));
}

function redactCapsuleSetListForKnowledgePods(
  capsuleSets: readonly LocalKnowledgeCapsuleSetListEntry[],
  summaries: readonly KnowledgePodSummary[],
): readonly LocalKnowledgeCapsuleSetListEntry[] {
  const names = knowledgePodDisplayNames(summaries, "pod-set");
  return capsuleSets.map((capsuleSet) => ({
    ...capsuleSet,
    displayName: names.get(String(capsuleSet.id)) ?? "Knowledge Pod Set",
  }));
}

function evidenceSafeCapsuleSetDisplayName(displayName: string): string {
  return isKnowledgePodEvidenceSafeText(displayName) ? displayName : "Knowledge Pod Set";
}

function evidenceSafeCapsuleSetDescription(description: string | undefined): {
  readonly description?: string;
} {
  return description !== undefined && isKnowledgePodEvidenceSafeText(description)
    ? { description }
    : {};
}

export async function runHandler(
  worker: () => Promise<RouteResult> | RouteResult,
): Promise<RouteResult> {
  try {
    return await worker();
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      return {
        status: 413,
        body: errorBody("PAYLOAD_TOO_LARGE", "Request body exceeds the size limit."),
      };
    }
    if (error instanceof InvalidRequest) {
      return badRequest("INVALID_REQUEST", error.message);
    }
    if (error instanceof KnowledgeNotFoundError) {
      return notFound(error.message);
    }
    if (error instanceof KnowledgeStoreError) {
      return serviceUnavailable(LOCAL_KNOWLEDGE_STORE_UNAVAILABLE_MESSAGE);
    }
    throw error;
  }
}

export async function handleListLocalKnowledgeCapsules(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runHandler(async () => {
    const { resolveAtlassianSyncJobRegistry } = await import("./atlassian/syncService.js");
    const syncs = resolveAtlassianSyncJobRegistry(deps);
    const env = openStoreForDeps(deps);
    try {
      const summaries = capsuleRunSummaries(env.store);
      const includePods = shouldIncludeKnowledgePods(ctx);
      const offers = projectPodList(
        env.store,
        listCapsules(env.store),
        includePods ? listValidatedKnowledgePodSummaries(env.store, "pod") : [],
        ctx.correlationId,
      );
      const capsules = offers.capsules.map((capsule) => {
        const latestRun = summaries.get(capsule.id);
        return {
          id: capsule.id,
          displayName: capsule.displayName,
          lifecycleState: capsule.lifecycleState,
          sourceCount: capsule.sourceIds.length,
          updatedAt: capsule.updatedAt,
          ...connectorPodSyncState(env.store, capsule, syncs),
          failedDocuments: countDocumentStatus(env.store, capsule.id, "failed"),
          ...(latestRun === undefined ? {} : { latestRun }),
        };
      });
      if (!includePods) return { status: 200, body: { capsules } };
      const knowledgePods = withSearchModelState(deps, env.store, offers.summaries);
      return {
        status: 200,
        body: {
          capsules: redactCapsuleListForKnowledgePods(capsules, knowledgePods),
          knowledgePods,
        },
      };
    } finally {
      env.close();
    }
  });
}

export async function handleListLocalKnowledgeCapsuleSets(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runHandler(() => {
    const env = openStoreForDeps(deps);
    try {
      const capsuleSets = listCapsuleSets(env.store).map((capsuleSet) => ({
        id: capsuleSet.id,
        displayName: evidenceSafeCapsuleSetDisplayName(capsuleSet.displayName),
        capsuleCount: capsuleSet.capsuleIds.length,
        composedAt: capsuleSet.composedAt,
      }));
      if (!shouldIncludeKnowledgePods(ctx)) return { status: 200, body: { capsuleSets } };
      const knowledgePods = withSearchModelState(
        deps,
        env.store,
        withRefusedPods(
          env.store,
          listValidatedKnowledgePodSummaries(env.store, "pod-set"),
          ctx.correlationId,
        ),
      );
      return {
        status: 200,
        body: {
          capsuleSets: redactCapsuleSetListForKnowledgePods(capsuleSets, knowledgePods),
          knowledgePods,
        },
      };
    } finally {
      env.close();
    }
  });
}

// ─── Create a capsule set (Slice 4 / Issue #189) — non-destructive composition ──

function parseSetCapsuleIds(raw: unknown): readonly KnowledgeCapsuleId[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new InvalidRequest('Field "capsuleIds" must be a non-empty array.');
  }
  if (raw.length > CAPSULE_SET_MAX_MEMBERS) {
    throw new InvalidRequest(
      `A capsule set may reference at most ${String(CAPSULE_SET_MAX_MEMBERS)} capsules.`,
    );
  }
  const seen = new Set<string>();
  const capsuleIds: KnowledgeCapsuleId[] = [];
  for (const id of raw) {
    if (typeof id !== "string" || id.trim().length === 0) {
      throw new InvalidRequest('Every "capsuleIds" entry must be a non-empty string.');
    }
    if (seen.has(id)) {
      throw new InvalidRequest(`Duplicate capsule id in the set request: ${id}.`);
    }
    seen.add(id);
    capsuleIds.push(id as KnowledgeCapsuleId);
  }
  return capsuleIds;
}

function parseCreateCapsuleSetInput(body: Record<string, unknown>): {
  readonly displayName: string;
  readonly description?: string;
  readonly capsuleIds: readonly KnowledgeCapsuleId[];
} {
  if (typeof body.displayName !== "string") {
    throw new InvalidRequest('Field "displayName" must be a non-empty string.');
  }
  const displayName = requireEvidenceSafeDisplayText("displayName", body.displayName);
  const capsuleIds = parseSetCapsuleIds(body.capsuleIds);
  const description = safeOptionalEvidenceDisplayText("description", body.description);
  return description === undefined
    ? { displayName, capsuleIds }
    : { displayName, description, capsuleIds };
}

export async function handleCreateLocalKnowledgeCapsuleSet(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runHandler(async () => {
    const input = parseCreateCapsuleSetInput(await readJsonObject(ctx.req, ctx.correlationId));
    const env = openStoreForDeps(deps);
    try {
      const set = composeCapsules(env.store, {
        displayName: input.displayName,
        ...(input.description !== undefined ? { description: input.description } : {}),
        capsuleIds: input.capsuleIds,
      });
      return {
        status: 201,
        body: {
          capsuleSet: {
            id: set.id,
            displayName: evidenceSafeCapsuleSetDisplayName(set.displayName),
            ...evidenceSafeCapsuleSetDescription(set.description),
            capsuleIds: set.capsuleIds,
            capsuleCount: set.capsuleIds.length,
            composedAt: set.composedAt,
          },
        },
      };
    } catch (error) {
      if (error instanceof CompositionError) {
        return badRequest("INVALID_REQUEST", error.message);
      }
      throw error;
    } finally {
      env.close();
    }
  });
}

function parseCapsuleSetId(ctx: RouteContext): CapsuleSetId {
  const capsuleSetId = ctx.params.capsuleSetId;
  if (capsuleSetId === undefined) {
    throw new InvalidRequest("Route parameter capsuleSetId is required.");
  }
  return capsuleSetId as CapsuleSetId;
}

// ─── Delete a capsule set (#1929 audit fix) — membership-only deletion; never touches the
// member capsules themselves, only the set's metadata row and membership rows. ────────────

export async function handleDeleteLocalKnowledgeCapsuleSet(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runHandler(() => {
    const capsuleSetId = parseCapsuleSetId(ctx);
    const env = openStoreForDeps(deps);
    try {
      deleteCapsuleSet(env.store, capsuleSetId);
      return { status: 200, body: { ok: true, capsuleSetId } };
    } finally {
      env.close();
    }
  });
}

// ─── Update a capsule's display name / description (Slice 4 / Issue #189) ───────
// Metadata persistence requires a schema migration and is intentionally NOT supported here yet;
// a metadata-bearing patch is rejected with a clear 400 rather than silently dropped.

function parseContextualRetrievalPatch(value: unknown): CapsuleContextualRetrievalSettings {
  const validation = validateCapsuleContextualRetrievalSettings(value);
  if (!validation.ok) {
    throw new InvalidRequest(validation.errors.join(" "));
  }
  return validation.value;
}

function parseModelUsePolicyPatch(value: unknown): KnowledgePodModelUsePolicy {
  const validation = validateKnowledgePodModelUsePolicy(value);
  if (!validation.ok) {
    throw new InvalidRequest(validation.errors.join(" "));
  }
  return validation.value;
}

function parseDisplayNamePatch(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new InvalidRequest('Field "displayName" must be a non-empty string when provided.');
  }
  return requireSafeDisplayText("displayName", value);
}

function parseDescriptionPatch(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new InvalidRequest('Field "description" must be a string when provided.');
  }
  const trimmed = value.trim();
  if (!isKnowledgePodEvidenceSafeText(trimmed)) {
    throw new InvalidRequest('Field "description" must be evidence-safe when provided.');
  }
  return trimmed;
}

function patchHasFields(patch: CapsuleDetailsPatch): boolean {
  return (
    patch.displayName !== undefined ||
    patch.description !== undefined ||
    patch.contextualRetrieval !== undefined ||
    patch.modelUsePolicy !== undefined
  );
}

function parseUpdateCapsuleInput(body: Record<string, unknown>): CapsuleDetailsPatch {
  if (body.metadata !== undefined) {
    throw new InvalidRequest(
      [
        "Capsule metadata updates are not yet supported;",
        "update displayName, description, or contextualRetrieval.",
      ].join(" "),
    );
  }
  const patch: {
    displayName?: string;
    description?: string;
    contextualRetrieval?: CapsuleContextualRetrievalSettings;
    modelUsePolicy?: KnowledgePodModelUsePolicy;
  } = {};
  const displayName = parseDisplayNamePatch(body.displayName);
  const description = parseDescriptionPatch(body.description);
  if (displayName !== undefined) {
    patch.displayName = displayName;
  }
  if (description !== undefined) {
    patch.description = description;
  }
  if (body.contextualRetrieval !== undefined) {
    patch.contextualRetrieval = parseContextualRetrievalPatch(body.contextualRetrieval);
  }
  if (body.modelUsePolicy !== undefined) {
    patch.modelUsePolicy = parseModelUsePolicyPatch(body.modelUsePolicy);
  }
  if (!patchHasFields(patch)) {
    throw new InvalidRequest(
      "Patch must include displayName, description, contextualRetrieval, or modelUsePolicy.",
    );
  }
  return patch;
}

export async function handleUpdateLocalKnowledgeCapsule(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runHandler(async () => {
    const capsuleId = parseCapsuleId(ctx);
    const patch = parseUpdateCapsuleInput(await readJsonObject(ctx.req, ctx.correlationId));
    const env = openStoreForDeps(deps);
    try {
      if (patch.contextualRetrieval !== undefined) {
        const current = getCapsule(env.store, capsuleId);
        if (current !== undefined && hasOnlyConnectorSources(env.store, current)) {
          return conflict(
            "Sync does not generate retrieval context for connected pods.",
            "connector-sync-required",
          );
        }
      }
      const capsule = updateCapsuleDetails(env.store, capsuleId, patch);
      return {
        status: 200,
        body: await buildCapsuleResponseBody(
          deps,
          env.store,
          env.dbPath,
          capsule.id,
          ctx.correlationId,
        ),
      };
    } finally {
      env.close();
    }
  });
}

export async function handleCreateLocalKnowledgeCapsule(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runHandler(async () => {
    const input = parseCreateCapsuleInput(await readJsonObject(ctx.req, ctx.correlationId));
    const env = openStoreForDeps(deps);
    try {
      const chosen = newPodEmbeddingProvider(
        currentGatewayConfig(deps),
        env.store,
        ctx.correlationId,
      );
      if (!chosen.ok) return chosen.result;
      const provider = chosen.provider;
      const capsuleId = randomUUID() as KnowledgeCapsule["id"];
      const capsule = createCapsule(
        env.store,
        {
          id: capsuleId,
          displayName: input.displayName,
          ...(input.description !== undefined ? { description: input.description } : {}),
          tags: [],
          retrievalEffort: "default",
          outputMode: "snippets",
          answerGroundingPolicy: "require-citations",
          modelUsePolicy: input.modelUsePolicy ?? standardPodModelUsePolicy(),
          embeddingModelIdentity: provisionalEmbeddingIdentity(provider),
          lifecycleState: "draft",
          storageReference: createCapsuleStorageReference(capsuleId),
        },
        createSqliteAuditSink(env.store),
      );
      return {
        status: 201,
        body: await buildCapsuleResponseBody(
          deps,
          env.store,
          env.dbPath,
          capsule.id,
          ctx.correlationId,
        ),
      };
    } finally {
      env.close();
    }
  });
}

export async function handleGetLocalKnowledgeCapsule(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runHandler(async () => {
    const capsuleId = parseCapsuleId(ctx);
    const env = openStoreForDeps(deps);
    try {
      const capsule = getCapsule(env.store, capsuleId);
      if (capsule === undefined) {
        return notFound(`Capsule not found: ${capsuleId}`);
      }
      return {
        status: 200,
        body: await buildCapsuleResponseBody(
          deps,
          env.store,
          env.dbPath,
          capsule.id,
          ctx.correlationId,
        ),
      };
    } finally {
      env.close();
    }
  });
}

// ─── The indexing routes' own activity-log spine ──────────────────────────────
//
// The field incident: a Knowledge Pod run sits at "0 of 1 documents, 0 of 36 vectors" for six
// minutes and is then cancelled, and `server.log` holds nothing at all between the operator's
// click and the silence. `keiko-local-knowledge` instruments the run itself, but every one of its
// lines exists only once a run REACHES the orchestrator, so their absence is ambiguous in exactly
// the way that cost four releases of guesswork: it reads identically whether the POST was refused
// at the route, whether the detached run died before opening the store, or whether the run started
// and hung. These routes therefore write one line at every exit, so absence means one thing only.
//
// CORRELATION. The orchestrator puts the job uuid verbatim in `correlationId` and the capsule as a
// truncated sha-256 in `extra.capsuleIdDigest` (`writeKnowledgeLog`). These lines use the same two
// fields computed the same way — that identity is the whole of item 1: the minted job id otherwise
// exists only in the 202 response body, and the operator's request joins to no later line at all.
const INDEXING_LOG_DIGEST_LENGTH = 16;

const INDEXING_CAPSULE_ID_DIGEST_FIELD = {
  type: "string",
  dataClass: "digest",
  required: true,
  maxLength: 16,
} as const;

const INDEXING_OPERATION_BASE = {
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  category: "indexing",
  owner: "keiko-server",
  releaseImpact: "patch",
} as const;

const INDEXING_START_REFUSED_OPERATION = defineActivityLogOperation({
  ...INDEXING_OPERATION_BASE,
  op: "indexing.start.refused",
  emitter: "local-knowledge-handlers.refuseIndexingStart",
  fields: {
    capsuleIdDigest: INDEXING_CAPSULE_ID_DIGEST_FIELD,
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "capsule-not-found",
        "capsule-has-no-sources",
        "connector-sync-required",
        "no-embedding-capable-model",
        "search-model-change-open",
        "embedding-preflight-failed",
        "resume-job-unavailable",
        "job-already-running",
        "run-already-starting",
        "source-location-denied",
      ],
    },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["indexing-route"],
  proofIds: ["indexing.start.refused.line"],
});

const INDEXING_DETACHED_RUN_FAILED_OPERATION = defineActivityLogOperation({
  ...INDEXING_OPERATION_BASE,
  op: "indexing.detached-run.failed",
  emitter: "local-knowledge-handlers.reportDetachedIndexingFailure",
  fields: {
    capsuleIdDigest: INDEXING_CAPSULE_ID_DIGEST_FIELD,
    stage: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["pre-orchestrator"],
    },
    failureKind: { type: "string", dataClass: "error-kind", required: true, maxLength: 64 },
    frames: {
      type: "string-array",
      dataClass: "safe-platform-class",
      required: false,
      maxLength: 512,
      maxItems: 8,
    },
    causeChain: {
      type: "string-array",
      dataClass: "error-kind",
      required: false,
      maxLength: 128,
      maxItems: 5,
    },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["indexing-detached-run"],
  proofIds: ["indexing.detached-run.failed.line"],
});

const INDEXING_DETACHED_RUN_LAUNCHED_OPERATION = defineActivityLogOperation({
  ...INDEXING_OPERATION_BASE,
  op: "indexing.detached-run.launched",
  emitter: "local-knowledge-handlers.launchDetachedCapsuleIndexing",
  fields: {
    capsuleIdDigest: INDEXING_CAPSULE_ID_DIGEST_FIELD,
    jobIdMinted: { type: "boolean", dataClass: "closed-enum", required: true },
  },
  causal: "parent-correlation",
  lifecycle: "start",
  analyzerProjection: "process-lifecycle",
  failureClasses: ["indexing-detached-run"],
  proofIds: ["indexing.detached-run.launched.line"],
});

const INDEXING_START_ACCEPTED_OPERATION = defineActivityLogOperation({
  ...INDEXING_OPERATION_BASE,
  op: "indexing.start.accepted",
  emitter: "local-knowledge-handlers.acceptDetachedIndexingStart",
  fields: {
    capsuleIdDigest: INDEXING_CAPSULE_ID_DIGEST_FIELD,
    jobIdMinted: { type: "boolean", dataClass: "closed-enum", required: true },
    sourceCount: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "start",
  analyzerProjection: "process-lifecycle",
  failureClasses: ["indexing-route"],
  proofIds: ["indexing.start.accepted.line"],
});

const INDEXING_CANCEL_REQUESTED_OPERATION = defineActivityLogOperation({
  ...INDEXING_OPERATION_BASE,
  op: "indexing.cancel.requested",
  emitter: "local-knowledge-handlers.handleCancelLocalKnowledgeCapsuleIndexing",
  fields: {
    capsuleIdDigest: INDEXING_CAPSULE_ID_DIGEST_FIELD,
  },
  causal: "correlation",
  lifecycle: "start",
  analyzerProjection: "timeline",
  failureClasses: ["indexing-cancellation"],
  proofIds: ["indexing.cancel.requested.line"],
});

const INDEXING_CANCEL_REFUSED_OPERATION = defineActivityLogOperation({
  ...INDEXING_OPERATION_BASE,
  op: "indexing.cancel.refused",
  emitter: "local-knowledge-handlers.handleCancelLocalKnowledgeCapsuleIndexing.refused",
  fields: {
    capsuleIdDigest: INDEXING_CAPSULE_ID_DIGEST_FIELD,
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["capsule-not-found", "no-running-job"],
    },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["indexing-cancellation"],
  proofIds: ["indexing.cancel.refused.line"],
});

const INDEXING_CANCEL_ACCEPTED_OPERATION = defineActivityLogOperation({
  ...INDEXING_OPERATION_BASE,
  op: "indexing.cancel.accepted",
  emitter: "local-knowledge-handlers.handleCancelLocalKnowledgeCapsuleIndexing.accepted",
  fields: {
    capsuleIdDigest: INDEXING_CAPSULE_ID_DIGEST_FIELD,
    cancellationRequested: { type: "boolean", dataClass: "closed-enum", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["indexing-cancellation"],
  proofIds: ["indexing.cancel.accepted.line"],
});

// The raw capsule id is a customer-chosen handle, so it is never written; the digest is one-way,
// stable across every line of a run, and exempt from the opaque-token guard for exactly this use.
export function capsuleLogDigest(capsuleId: KnowledgeCapsule["id"]): string {
  return createHash("sha256")
    .update(String(capsuleId))
    .digest("hex")
    .slice(0, INDEXING_LOG_DIGEST_LENGTH);
}

interface IndexingRouteLog {
  readonly logger: ServerLogger;
  readonly capsuleIdDigest: string;
  readonly correlationId: string;
}

export function indexingRouteLog(
  capsuleId: KnowledgeCapsule["id"],
  correlationId: string | undefined,
): IndexingRouteLog {
  return {
    logger: getServerLogger(),
    capsuleIdDigest: capsuleLogDigest(capsuleId),
    correlationId: correlationIdOrUnknown(correlationId),
  };
}

function indexingLogWithCorrelation(
  log: IndexingRouteLog,
  correlationId: string | undefined,
): IndexingRouteLog {
  // Without a job of its own the line keeps the request's id.
  return correlationId === undefined ? log : { ...log, correlationId };
}

function closedIndexingErrorKind(errorKind: string): ActivityLogErrorKind {
  return activityLogErrorKindOr(errorKind, "internal");
}

function indexingFailureKind(error: unknown): string {
  const errorKind = errorKindOf(error);
  return errorKind.length <= 64 ? errorKind : "unknown";
}

// The ways the start and reindex routes can say no. The status number cannot tell them apart — most
// of them are 409 — so the reason is the field an operator actually reads, and it is a closed union
// so a new refusal path cannot be added without naming itself here.
type IndexingStartRefusal =
  | "capsule-not-found"
  | "capsule-has-no-sources"
  | "connector-sync-required"
  | ProcessingModelRefusal
  | "resume-job-unavailable"
  | "job-already-running"
  | "run-already-starting"
  | "source-location-denied";

const UNAVAILABLE_MODEL_REFUSALS: ReadonlySet<IndexingStartRefusal> = new Set([
  "no-embedding-capable-model",
  "embedding-preflight-failed",
]);
const INVALID_START_REFUSALS: ReadonlySet<IndexingStartRefusal> = new Set([
  "capsule-not-found",
  "capsule-has-no-sources",
]);

function indexingStartRefusalErrorKind(reason: IndexingStartRefusal): ActivityLogErrorKind {
  if (reason === "source-location-denied") return "authority-denied";
  if (UNAVAILABLE_MODEL_REFUSALS.has(reason)) return "unavailable";
  return INVALID_START_REFUSALS.has(reason) ? "invalid-request" : "conflict";
}

// Warn, not info: a refused index is the operator's own click coming back rejected, and it must
// survive the level an operator filters to when a pod will not build.
function refuseIndexingStart(
  log: IndexingRouteLog,
  reason: IndexingStartRefusal,
  response: RouteResult,
): RouteResult {
  log.logger.warn(
    activityLogEvent(
      INDEXING_START_REFUSED_OPERATION,
      {
        correlationId: log.correlationId,
        status: response.status,
        errorKind: indexingStartRefusalErrorKind(reason),
      },
      {
        capsuleIdDigest: log.capsuleIdDigest,
        reason,
        completeness: "complete",
        loss: "none",
      },
    ),
  );
  return response;
}

// Resolve the named Pod and refuse forced indexing when only its Sync can supply the files.
// A full re-embed can fall back to source extraction when stored text cannot be re-embedded.
function indexableCapsule(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  log: IndexingRouteLog,
  request?: CapsuleReindexRequest,
):
  | { readonly capsule: KnowledgeCapsule; readonly refusal?: undefined }
  | { readonly capsule?: undefined; readonly refusal: RouteResult } {
  const capsule = getCapsule(store, capsuleId);
  if (capsule === undefined) {
    const response = notFound(`Capsule not found: ${capsuleId}`);
    return { refusal: refuseIndexingStart(log, "capsule-not-found", response) };
  }
  if (
    request !== undefined &&
    isForcedReindex(request) &&
    hasOnlyConnectorSources(store, capsule)
  ) {
    const message = "Use Sync to update this Knowledge Pod from its connection.";
    return {
      refusal: refuseIndexingStart(
        log,
        "connector-sync-required",
        conflict(message, "connector-sync-required"),
      ),
    };
  }
  if (capsule.sourceIds.length > 0) return { capsule };
  return {
    refusal: refuseIndexingStart(log, "capsule-has-no-sources", emptyCapsuleIndexingConflict()),
  };
}

// ─── One index run per pod ────────────────────────────────────────────────────

type IndexingAdmission =
  | {
      readonly signal: AbortSignal;
      readonly resumeJob?: IndexingJobRecord | undefined;
      readonly refusal?: undefined;
    }
  | { readonly signal?: undefined; readonly refusal: RouteResult };

/**
 * The one admission for start, reindex and the repair after an update (LK-003, Epic #189). It decides
 * and takes the pod without an `await` in between: from here until the run has ended, a second request
 * is refused, also while no job row exists yet. Whoever is admitted gives the pod back with
 * `endIndexingRun` on every path.
 *
 * A connector sync and a manual refresh are not admitted here. They have controllers of their own and
 * take turns with these runs in `keiko-local-knowledge`.
 */
export function admitIndexingRun(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  log: IndexingRouteLog,
  resumeJob?: IndexingJobRecord,
): IndexingAdmission {
  // The row of the job to resume says `running` although nothing runs it. A run that has closed its
  // row still holds the pod until it has ended.
  const blockingJobId =
    (resumeJob === undefined ? latestRunningJobId(store, capsuleId) : undefined) ??
    localKnowledgeIndexingRegistry.activeJobId(String(capsuleId));
  if (blockingJobId !== undefined) {
    // Correlated to the job that is BLOCKING this request, not to the refused one: "which run
    // is holding the capsule" is the only useful next question after this 409.
    return {
      refusal: refuseIndexingStart(
        indexingLogWithCorrelation(log, blockingJobId),
        "job-already-running",
        runningIndexingJobConflict(capsuleId, blockingJobId),
      ),
    };
  }
  try {
    const controller = localKnowledgeIndexingRegistry.start(String(capsuleId));
    return { signal: controller.signal, ...(resumeJob === undefined ? {} : { resumeJob }) };
  } catch (cause) {
    if (!(cause instanceof LocalKnowledgeIndexingBusyError)) throw cause;
    return { refusal: refuseIndexingStart(log, "run-already-starting", conflict(cause.message)) };
  }
}

export function endIndexingRun(capsuleId: KnowledgeCapsuleId): void {
  localKnowledgeIndexingRegistry.complete(String(capsuleId));
}

function admitReindex(
  store: KnowledgeStore,
  capsule: KnowledgeCapsule,
  requestedJobId: string | undefined,
  log: IndexingRouteLog,
): IndexingAdmission {
  if (requestedJobId === undefined) return admitIndexingRun(store, capsule.id, log);
  const recovery = findIndexingRecoveryCandidate(store, capsule.id);
  const resumeJob = requestedResumeJob(store, capsule, requestedJobId, recovery);
  return resumeJob === undefined
    ? {
        refusal: refuseIndexingStart(log, "resume-job-unavailable", unavailableResumeJobConflict()),
      }
    : admitIndexingRun(store, capsule.id, log, resumeJob);
}

// ─── Detached indexing runs (2026-08 field review) ───────────────────────────
// The start route used to await the WHOLE indexing job inside one HTTP POST — a multi-hour
// pending response with zero bytes written. Any transport blip (laptop sleep, BFF restart,
// webview reload) rejected the fetch and decoupled the UI from a still-running job: the
// progress panel vanished, the Index button re-enabled, and every click answered 409
// "already running" — indistinguishable from a hang. The route now answers 202 the moment the
// job is admitted; the persisted job row drives the UI's existing 2s polling, including
// re-attach after a page reload. Each detached run owns its own store handle and reports its
// failures through the job row plus a redacted operator diagnostic — never silently.
const detachedIndexingRuns = new Map<string, Promise<void>>();

// Test/shutdown seam: resolve once the capsule's detached run (if any) reaches its terminal
// state. Production code never calls this — the job row is the production source of truth.
export async function awaitDetachedCapsuleIndexing(capsuleId: string): Promise<void> {
  const pending = detachedIndexingRuns.get(capsuleId);
  if (pending !== undefined) await pending;
}

function reportDetachedIndexingFailure(
  deps: UiHandlerDeps,
  log: IndexingRouteLog,
  correlationId: string,
  error: unknown,
): void {
  // The activity log first. The diagnostic below has always existed, but it lands in a different
  // file: an operator reading the ONE log this instrumentation exists for otherwise sees the
  // launch line and then nothing, forever, for a run that died before the orchestrator ever wrote
  // `indexing.job.started`. `errorKindOf` reads only a coded `code`/`name` — never the message,
  // which can carry a path or a body fragment.
  const failureKind = indexingFailureKind(error);
  log.logger.error(
    activityLogEvent(
      INDEXING_DETACHED_RUN_FAILED_OPERATION,
      { correlationId: log.correlationId, errorKind: closedIndexingErrorKind(failureKind) },
      {
        capsuleIdDigest: log.capsuleIdDigest,
        stage: "pre-orchestrator",
        failureKind,
        frames: keikoStackFrames(error),
        causeChain: causeChain(error),
        completeness: "complete",
        loss: "none",
      },
    ),
  );
  // The job row already carries the terminal state for orchestrated failures; this is the backstop
  // for failures BEFORE the orchestrator owns the run. Never silent.
  emitServerDiagnostic(
    deps.diagnostics,
    serverDiagnosticFromError({
      correlationId,
      operation: "local-knowledge.indexing",
      source: "local-knowledge.detached-indexing",
      error,
      summary: "A detached capsule indexing run failed before reaching a terminal state.",
      redact: (message): string => String(deps.redactor(message)),
    }),
  );
}

function launchDetachedCapsuleIndexing(
  deps: UiHandlerDeps,
  resolved: ResolvedCapsuleEmbeddingProvider,
  signal: AbortSignal,
  jobId: string | undefined,
  requestCorrelationId: string | undefined,
): void {
  const key = String(resolved.capsule.id);
  // One id across both evidence surfaces. When the route minted a job id, the launch line, every
  // orchestrator line for the run and the failure diagnostic all carry it, so the operator reads
  // one thread instead of three unrelated records; the repository-pod path mints its id deeper in,
  // so a fresh correlation id stands in and `jobIdMinted: false` says so on the line.
  const correlationId = jobId ?? newCorrelationId();
  const log = indexingRouteLog(resolved.capsule.id, correlationId);
  // Item 3: the launch itself. Everything between the 202 and the orchestrator's first line — the
  // store open and its migrations — used to be unwitnessed, so a throw there surfaced as a
  // context-free diagnostic and a HANG there was indistinguishable from a run never launched.
  log.logger.info(
    activityLogEvent(
      INDEXING_DETACHED_RUN_LAUNCHED_OPERATION,
      {
        correlationId: log.correlationId,
        parentCorrelationId: correlationIdOrUnknown(requestCorrelationId),
      },
      {
        capsuleIdDigest: log.capsuleIdDigest,
        jobIdMinted: jobId !== undefined,
        completeness: "complete",
        loss: "none",
      },
    ),
  );
  // The body starts on a microtask, after the launch-map key below is registered. Run inline, a
  // synchronous store-open throw would execute the finally's delete BEFORE the set, and the key
  // would then stay registered forever.
  const run = Promise.resolve().then(async (): Promise<void> => {
    // The store open lives INSIDE the try: openKnowledgeStore throws on open/migration failure,
    // and a throw before the handler would leave the rejection unhandled (production never awaits
    // this promise).
    let env: ReturnType<typeof openStoreForDeps> | undefined;
    try {
      env = openStoreForDeps(deps);
      await runCapsuleIndexingJob(deps, env.store, resolved.capsule, {
        provider: resolved.provider,
        signal,
        mode: undefined,
        force: false,
        replacement: resolved.replacement,
        ...(jobId !== undefined ? { jobId } : {}),
        correlationId,
      });
    } catch (error) {
      reportDetachedIndexingFailure(deps, log, correlationId, error);
    } finally {
      // First: a store that fails to close must not leave the pod taken.
      endIndexingRun(resolved.capsule.id);
      detachedIndexingRuns.delete(key);
      env?.close();
    }
  });
  detachedIndexingRuns.set(key, run);
}

function acceptDetachedIndexingStart(
  deps: UiHandlerDeps,
  store: ReturnType<typeof openKnowledgeStore>,
  resolved: ResolvedCapsuleEmbeddingProvider,
  signal: AbortSignal,
  log: IndexingRouteLog,
  requestCorrelationId: string | undefined,
): RouteResult {
  // Trust-boundary validation stays SYNCHRONOUS, before the 202: the deny-list is
  // re-validated against the canonical (realpath-resolved) roots at index time, and a
  // violation must answer this request as a 400 — detaching it would demote a refused
  // credential-directory walk to a buried diagnostic. The detached run repeats the
  // (idempotent) canonicalization harmlessly.
  try {
    canonicalizeCapsuleSourceRoots(store, resolved.capsule, requestCorrelationId);
  } catch (error) {
    // The start's own line: a refused location answers 400 like every other refused start (#4963).
    if (error instanceof InvalidRequest) {
      refuseIndexingStart(
        log,
        "source-location-denied",
        badRequest("INVALID_REQUEST", error.message),
      );
    }
    throw error;
  }
  // Repository pods mint their job id inside their own refresh flow; the standard path
  // pins the id up front so the 202 names the job the caller can poll.
  const jobId =
    repositoryPodSourceId(store, resolved.capsule) === undefined ? randomUUID() : undefined;
  // Item 1. Written BEFORE the launch so the file reads in causal order — accepted, launched,
  // indexing.job.started — and carrying the minted id in `correlationId`, which is the single
  // field that lets an operator grep the six blank minutes back to the request that opened them.
  // `sourceCount` is the shape the run was admitted with: "0 of 1 documents" is only diagnosable
  // against what the route believed it was starting.
  const acceptedLog = indexingLogWithCorrelation(log, jobId);
  acceptedLog.logger.info(
    activityLogEvent(
      INDEXING_START_ACCEPTED_OPERATION,
      { correlationId: acceptedLog.correlationId, status: 202 },
      {
        capsuleIdDigest: acceptedLog.capsuleIdDigest,
        jobIdMinted: jobId !== undefined,
        sourceCount: resolved.capsule.sourceIds.length,
        completeness: "complete",
        loss: "none",
      },
    ),
  );
  launchDetachedCapsuleIndexing(deps, resolved, signal, jobId, requestCorrelationId);
  return {
    status: 202,
    body: {
      ok: true,
      capsuleId: resolved.capsule.id,
      ...(jobId !== undefined ? { jobId } : {}),
    },
  };
}

export async function handleStartLocalKnowledgeCapsuleIndexing(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runHandler(async () => {
    const capsuleId = parseCapsuleId(ctx);
    await readJsonObject(ctx.req, ctx.correlationId);
    const log = indexingRouteLog(capsuleId, ctx.correlationId);
    const env = openStoreForDeps(deps);
    try {
      const { capsule, refusal } = indexableCapsule(env.store, capsuleId, log);
      if (capsule === undefined) return refusal;
      const model = await resolveProcessingModel(
        deps,
        env.store,
        capsule,
        "indexing",
        ctx.correlationId,
      );
      if (!model.ok) {
        return refuseIndexingStart(log, model.reason, processingModelConflict(model));
      }
      const { resolved } = model;
      const admission = admitIndexingRun(env.store, resolved.capsule.id, log);
      if (admission.refusal !== undefined) return admission.refusal;
      const { signal } = admission;
      try {
        return acceptDetachedIndexingStart(
          deps,
          env.store,
          resolved,
          signal,
          log,
          ctx.correlationId,
        );
      } catch (error) {
        // Nothing was launched, so no run ends this admission.
        endIndexingRun(resolved.capsule.id);
        throw error;
      }
    } finally {
      env.close();
    }
  });
}

export async function handleCancelLocalKnowledgeCapsuleIndexing(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runHandler(() => cancelLocalKnowledgeCapsuleIndexing(ctx, deps));
}

function logCancellationRefused(
  log: IndexingRouteLog,
  status: 404 | 409,
  reason: "capsule-not-found" | "no-running-job",
): void {
  log.logger.warn(
    activityLogEvent(
      INDEXING_CANCEL_REFUSED_OPERATION,
      {
        correlationId: log.correlationId,
        status,
        errorKind: status === 404 ? "invalid-request" : "conflict",
      },
      { capsuleIdDigest: log.capsuleIdDigest, reason, completeness: "complete", loss: "none" },
    ),
  );
}

function logCancellationAccepted(log: IndexingRouteLog): void {
  log.logger.warn(
    activityLogEvent(
      INDEXING_CANCEL_ACCEPTED_OPERATION,
      { correlationId: log.correlationId, status: 200 },
      {
        capsuleIdDigest: log.capsuleIdDigest,
        cancellationRequested: true,
        completeness: "complete",
        loss: "none",
      },
    ),
  );
}

async function cancelLocalKnowledgeCapsuleIndexing(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const capsuleId = parseCapsuleId(ctx);
  await readJsonObject(ctx.req, ctx.correlationId);
  const log = indexingRouteLog(capsuleId, ctx.correlationId);
  log.logger.info(
    activityLogEvent(
      INDEXING_CANCEL_REQUESTED_OPERATION,
      { correlationId: log.correlationId },
      { capsuleIdDigest: log.capsuleIdDigest, completeness: "complete", loss: "none" },
    ),
  );
  const env = openStoreForDeps(deps);
  try {
    const capsule = getCapsule(env.store, capsuleId);
    if (capsule === undefined) {
      logCancellationRefused(log, 404, "capsule-not-found");
      return notFound(`Capsule not found: ${capsuleId}`);
    }
    const runningJobId = latestRunningJobId(env.store, capsule.id);
    if (!requestRunningJobCancellation(env.store, capsule.id)) {
      logCancellationRefused(log, 409, "no-running-job");
      return conflict("No running indexing job was found for this capsule.");
    }
    const acceptedLog = indexingLogWithCorrelation(log, runningJobId);
    logCancellationAccepted(acceptedLog);
    return actionResponse(capsule.id);
  } finally {
    env.close();
  }
}

// ─── Connect a source folder to a capsule (Epic #189) ─────────────────────────
// A connector's entry point: attach a host folder (or file set) as a knowledge source
// so it can be indexed. Connectors deliberately reach OUTSIDE the workspace (the product
// connects ANY machine folder of manuals), so containment is by realpath + the always-on
// deny list (never index ~/.ssh, ~/.aws, .git, …) — not a workspace root. Format limits and
// per-file size limits for "folder"/"repository" scopes are enforced later by the indexing
// discovery walk; "files" scopes are a bounded, explicit list, so their per-file size is
// checked synchronously here too (see assertFilesScopeSizeLimits).

function connectScopeRootPath(scope: KnowledgeSourceScope): string {
  return scope.kind === "folder" || scope.kind === "files" ? scope.rootPath : scope.repositoryRoot;
}

const DOTTED_FOLDER_DISPLAY_LABEL_RE = /^\p{Lu}\p{Ll}{2,}\.\p{Lu}\p{Ll}{2,}$/u;

function derivedSourceDisplayName(scope: KnowledgeSourceScope): string {
  const raw = basename(connectScopeRootPath(scope)).normalize("NFKC");
  if (stripUnsafeFormatChars(raw) !== raw) return DERIVED_SOURCE_DISPLAY_NAME_FALLBACK;
  // Classify the intact basename before dots are converted into display separators. The narrow
  // TitleCase exception preserves human-authored names such as Engineering.Manuals without
  // turning lower-case DNS names or multi-label hosts into evidence-safe-looking labels.
  if (!isKnowledgePodEvidenceSafeText(raw) && !DOTTED_FOLDER_DISPLAY_LABEL_RE.test(raw)) {
    return DERIVED_SOURCE_DISPLAY_NAME_FALLBACK;
  }
  // The unbounded text is classified first: a cut must never make an unsafe name look safe.
  if (!isKnowledgePodEvidenceSafeText(raw.replaceAll(".", " ").replace(/\s+/gu, " ").trim())) {
    return DERIVED_SOURCE_DISPLAY_NAME_FALLBACK;
  }
  const bounded = derivedSourceNameShape(raw);
  return isKnowledgePodEvidenceSafeText(bounded) ? bounded : DERIVED_SOURCE_DISPLAY_NAME_FALLBACK;
}

function parseConnectSourceInput(body: Record<string, unknown>): {
  readonly scope: KnowledgeSourceScope;
  readonly displayName: string;
  /** False when the request named no source: the name was derived from the path. */
  readonly displayNameExplicit: boolean;
  readonly confirmBroadFolder: boolean;
} {
  const scopeRaw = body.scope;
  if (typeof scopeRaw !== "object" || scopeRaw === null || Array.isArray(scopeRaw)) {
    throw new InvalidRequest('Field "scope" must be a knowledge-source scope object.');
  }
  const scope = scopeRaw as KnowledgeSourceScope;
  assertScopeShape(scope);
  const explicitDisplayName = safeOptionalDisplayText("displayName", body.displayName);
  return {
    scope,
    displayName: explicitDisplayName ?? derivedSourceDisplayName(scope),
    displayNameExplicit: explicitDisplayName !== undefined,
    confirmBroadFolder: body.confirmBroadFolder === true,
  };
}

function parseRebindSourceInput(body: Record<string, unknown>): {
  readonly rootPath: string;
  readonly confirmBroadFolder: boolean;
} {
  const rootPath = body.rootPath;
  if (typeof rootPath !== "string" || rootPath.trim().length === 0) {
    throw new InvalidRequest('Field "rootPath" must be a non-empty string.');
  }
  return { rootPath: rootPath.trim(), confirmBroadFolder: body.confirmBroadFolder === true };
}

const SOURCE_CONFIRMATION_OPERATION = defineActivityLogOperation({
  ...INDEXING_OPERATION_BASE,
  op: "local-knowledge.source.confirmation-required",
  emitter: "local-knowledge-handlers.requireSourceConfirmation",
  fields: {
    capsuleIdDigest: INDEXING_CAPSULE_ID_DIGEST_FIELD,
    route: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["connect", "rebind"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["location", "file-count"],
    },
    fileCount: { type: "integer", dataClass: "count", required: true },
    capped: { type: "boolean", dataClass: "closed-enum", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["indexing-route"],
  proofIds: ["local-knowledge.source.confirmation-required.line"],
});

const SOURCE_CONNECT_OPERATION = defineActivityLogOperation({
  ...INDEXING_OPERATION_BASE,
  op: "local-knowledge.source.connect",
  emitter: "local-knowledge-handlers.settleSourceConnect",
  fields: {
    capsuleIdDigest: INDEXING_CAPSULE_ID_DIGEST_FIELD,
    route: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["connect", "rebind", "remove"],
    },
    scopeKind: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["folder", "files", "repository", "unknown"],
    },
    typedFile: { type: "boolean", dataClass: "closed-enum", required: true },
    confirmed: { type: "boolean", dataClass: "closed-enum", required: false },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "connected",
        "already-connected",
        "removed",
        "confirmation-required",
        "refused",
        "failed",
      ],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "invalid-request",
        "body-too-large",
        "denied-location",
        "denied-file",
        "path-unavailable",
        "not-a-folder",
        "file-too-large",
        "capsule-not-found",
        "source-not-found",
        "indexing-running",
        "duplicate-source",
        "store-failed",
        "internal",
      ],
    },
    failureKind: { type: "string", dataClass: "error-kind", required: false, maxLength: 64 },
    frames: {
      type: "string-array",
      dataClass: "safe-platform-class",
      required: false,
      maxLength: 512,
      maxItems: 8,
    },
    causeChain: {
      type: "string-array",
      dataClass: "error-kind",
      required: false,
      maxLength: 128,
      maxItems: 5,
    },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["indexing-route"],
  proofIds: ["local-knowledge.source.connect.line"],
});

// Why a source was not connected, with the closed error kind of each reason. A new refusal cannot be
// added without naming itself here.
const SOURCE_REFUSAL_ERROR_KINDS = {
  "invalid-request": "invalid-request",
  "body-too-large": "invalid-request",
  "denied-location": "authority-denied",
  "denied-file": "authority-denied",
  "path-unavailable": "invalid-request",
  "not-a-folder": "invalid-request",
  "file-too-large": "invalid-request",
  "capsule-not-found": "invalid-request",
  "source-not-found": "invalid-request",
  "indexing-running": "conflict",
  "duplicate-source": "conflict",
} as const satisfies Record<string, ActivityLogErrorKind>;

type SourceRefusal = keyof typeof SOURCE_REFUSAL_ERROR_KINDS;

// A refusal of the source itself: the same 400 as any invalid request, with its reason for the log.
class SourceRefused extends InvalidRequest {
  public constructor(
    public readonly reason: SourceRefusal,
    message: string,
  ) {
    super(message);
  }
}

// One request that connects or reconnects a source. The scope kind is "unknown" until the request
// (connect) or the stored source (rebind) named it.
type SourceLinkRoute = "connect" | "rebind" | "remove";

interface SourceConnectAttempt<Route extends SourceLinkRoute = SourceLinkRoute> {
  readonly route: Route;
  readonly capsuleId: KnowledgeCapsule["id"];
  readonly correlationId: string | undefined;
  scopeKind: KnowledgeSourceScope["kind"] | "unknown";
  typedFile: boolean;
  settled: boolean;
}

type SourceConnectSettlement =
  // `confirmed`: the request carried the person's confirmation of a broad folder.
  | { readonly outcome: "connected"; readonly confirmed: boolean }
  | { readonly outcome: "already-connected" | "removed" | "confirmation-required" }
  | { readonly outcome: "refused"; readonly reason: SourceRefusal }
  | { readonly outcome: "failed"; readonly error: unknown };

function sourceConnectFailureEvidence(error: unknown): {
  readonly reason: "store-failed" | "internal";
  readonly failureKind: string;
  readonly frames: readonly string[];
  readonly causeChain: readonly string[];
} {
  return {
    reason: error instanceof KnowledgeStoreError ? "store-failed" : "internal",
    failureKind: indexingFailureKind(error),
    frames: keikoStackFrames(error),
    causeChain: causeChain(error),
  };
}

function sourceConnectSeverity(settlement: SourceConnectSettlement): {
  readonly level: "info" | "warn" | "error";
  readonly errorKind?: ActivityLogErrorKind;
} {
  if (settlement.outcome === "refused") {
    return { level: "warn", errorKind: SOURCE_REFUSAL_ERROR_KINDS[settlement.reason] };
  }
  if (settlement.outcome !== "failed") return { level: "info" };
  const errorKind = settlement.error instanceof KnowledgeStoreError ? "unavailable" : "internal";
  return { level: "error", errorKind };
}

// The one line of an attempt. It is written as soon as the outcome stands, so an answer that cannot
// be built afterwards does not turn a connected source into a failed one.
function settleSourceConnect(
  attempt: SourceConnectAttempt,
  settlement: SourceConnectSettlement,
): void {
  attempt.settled = true;
  const { level, errorKind } = sourceConnectSeverity(settlement);
  getServerLogger()[level](
    activityLogEvent(
      SOURCE_CONNECT_OPERATION,
      {
        correlationId: correlationIdOrUnknown(attempt.correlationId),
        ...(errorKind === undefined ? {} : { errorKind }),
      },
      {
        capsuleIdDigest: capsuleLogDigest(attempt.capsuleId),
        route: attempt.route,
        scopeKind: attempt.scopeKind,
        typedFile: attempt.typedFile,
        outcome: settlement.outcome,
        ...(settlement.outcome === "connected" ? { confirmed: settlement.confirmed } : {}),
        ...(settlement.outcome === "refused" ? { reason: settlement.reason } : {}),
        ...(settlement.outcome === "failed" ? sourceConnectFailureEvidence(settlement.error) : {}),
        completeness: "complete",
        loss: "none",
      },
    ),
  );
}

function refuseSourceConnect(
  attempt: SourceConnectAttempt,
  reason: SourceRefusal,
  response: RouteResult,
): RouteResult {
  settleSourceConnect(attempt, { outcome: "refused", reason });
  return response;
}

function thrownSourceSettlement(error: unknown): SourceConnectSettlement {
  if (error instanceof SourceRefused) return { outcome: "refused", reason: error.reason };
  if (error instanceof InvalidRequest) return { outcome: "refused", reason: "invalid-request" };
  if (error instanceof BodyTooLargeError) return { outcome: "refused", reason: "body-too-large" };
  return { outcome: "failed", error };
}

// Both ways a source gets its root (connect and rebind) run in here, so whatever ends the request
// before its outcome stands still leaves the attempt's line.
async function runSourceConnect<Route extends SourceLinkRoute>(
  ctx: RouteContext,
  route: Route,
  worker: (attempt: SourceConnectAttempt<Route>) => Promise<RouteResult>,
): Promise<RouteResult> {
  return runHandler(async () => {
    const attempt: SourceConnectAttempt<Route> = {
      route,
      capsuleId: parseCapsuleId(ctx),
      correlationId: ctx.correlationId,
      scopeKind: "unknown",
      typedFile: false,
      settled: false,
    };
    try {
      return await worker(attempt);
    } catch (error) {
      if (!attempt.settled) settleSourceConnect(attempt, thrownSourceSettlement(error));
      throw error;
    }
  });
}

// The open store and the pod the attempt names, or the refusal of a pod that is gone.
async function withSourcePod(
  attempt: SourceConnectAttempt,
  deps: UiHandlerDeps,
  work: (
    env: ReturnType<typeof openStoreForDeps>,
    capsule: KnowledgeCapsule,
  ) => Promise<RouteResult>,
): Promise<RouteResult> {
  const env = openStoreForDeps(deps);
  try {
    const capsule = getCapsule(env.store, attempt.capsuleId);
    if (capsule !== undefined) return await work(env, capsule);
    const response = notFound(`Capsule not found: ${attempt.capsuleId}`);
    return refuseSourceConnect(attempt, "capsule-not-found", response);
  } finally {
    env.close();
  }
}

// The source root reaching the gate is already canonical (realpath), so the home folder is too: a
// symlinked home must still be recognised.
function canonicalHomeDir(): string {
  const home = homedir();
  // A missing home keeps its spelling; the file-count bound still applies.
  return existsSync(home) ? realpathSync(home) : home;
}

// The one gate every new folder passes on its way into a pod (connect and rebind): a broad folder is
// added only once the person saw how many files it holds. A request that stores nothing, the
// identical folder again or a duplicate, is answered without it. Returns the answer to send instead of
// adding, or undefined when the folder may be added now.
function requireSourceConfirmation(
  attempt: SourceConnectAttempt<"connect" | "rebind">,
  scope: KnowledgeSourceScope,
  confirmed: boolean,
): RouteResult | undefined {
  if (confirmed) return undefined;
  const breadth = assessSourceBreadth(nodeWorkspaceFs, scope, { homeDir: canonicalHomeDir() });
  if (!breadth.broad) return undefined;
  getServerLogger().info(
    activityLogEvent(
      SOURCE_CONFIRMATION_OPERATION,
      { correlationId: correlationIdOrUnknown(attempt.correlationId), status: 200 },
      {
        capsuleIdDigest: capsuleLogDigest(attempt.capsuleId),
        route: attempt.route,
        reason: breadth.reason,
        fileCount: breadth.fileCount,
        capped: breadth.capped,
        completeness: "complete",
        loss: "none",
      },
    ),
  );
  settleSourceConnect(attempt, { outcome: "confirmation-required" });
  const confirmationRequired: LocalKnowledgeSourceConfirmation = {
    reason: breadth.reason,
    fileCount: breadth.fileCount,
    capped: breadth.capped,
  };
  return { status: 200, body: { confirmationRequired } };
}

function rebindScopeRoot(scope: KnowledgeSourceScope, rootPath: string): KnowledgeSourceScope {
  if (scope.kind === "folder") {
    return { ...scope, rootPath };
  }
  if (scope.kind === "files") {
    return { ...scope, rootPath };
  }
  return { ...scope, repositoryRoot: rootPath };
}

function persistSourceRootRebind(
  store: ReturnType<typeof openKnowledgeStore>,
  capsule: KnowledgeCapsule,
  source: KnowledgeSource,
  scope: KnowledgeSourceScope,
): void {
  updateSourceScopeInCapsule(store, capsule.id, source.id, scope, createSqliteAuditSink(store));
  if (!capsuleCanAnswer(store, capsule) || countForTable(store, "vectors", capsule.id) === 0)
    updateCapsuleState(store, capsule.id, "stale");
}

function unavailableSourcePath(): SourceRefused {
  return new SourceRefused("path-unavailable", "Source path does not exist or is not accessible.");
}

// "files" scopes carry a bounded, explicit relative-file list from a native multi-file pick
// (unlike "folder"/"repository" scopes, which are an unbounded recursive walk deferred to
// indexing), so it is cheap and safe to reject oversized files synchronously at connect time
// rather than let indexing discover them later. Reuses the same maxRawFileBytes ceiling that
// indexing enforces (resolveLargeDocumentPolicy), so connect-time and index-time limits stay
// numerically identical.
function assertFilesScopeSizeLimits(root: string, files: readonly string[]): void {
  for (const relativeFile of files) {
    const absolutePath = join(root, relativeFile);
    let fileStats: ReturnType<typeof statSync>;
    try {
      fileStats = statSync(absolutePath);
    } catch {
      throw unavailableSourcePath();
    }
    if (fileStats.size > DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY.maxRawFileBytes) {
      throw new SourceRefused(
        "file-too-large",
        "One or more selected files exceed the maximum indexable file size.",
      );
    }
  }
}

// "Folder or file": a typed path that names one file (the Add documents path entry, where no
// native dialog exists) becomes the same single-file scope the native Files… dialog produces, so
// every guard below (denied paths, size ceiling, dedup) and the source's name treat both alike.
// Anything else, including a path that does not exist, is left to the guard to refuse.
function isRegularFileWithoutLink(path: string): boolean {
  // existsSync answers false, never throws, for a path the process may not look at (EACCES) or an
  // invalid one; lstat then tells a regular file from a link or a folder.
  if (!existsSync(path)) return false;
  return lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

export function typedFileAsFilesScope(scope: KnowledgeSourceScope): KnowledgeSourceScope {
  if (scope.kind !== "folder") return scope;
  if (scope.includeGlobs !== undefined || scope.excludeGlobs !== undefined) return scope;
  // A missing or unreadable path stays a folder scope, and the guard refuses it with its own words.
  // lstat: a link is never taken for a file here, so it cannot point past the denied paths. A path
  // that vanished meanwhile reads as missing, never as an unhandled error; a path the process may
  // not look at (EACCES) stays a folder scope too, so the guard answers it as invalid input.
  if (!isRegularFileWithoutLink(scope.rootPath)) return scope;
  return { kind: "files", rootPath: dirname(scope.rootPath), files: [basename(scope.rootPath)] };
}

// The connect request after the guards: a typed file becomes a single-file scope and is named like
// a picked one, from its scope, unless the person typed a name.
function guardedConnectInput(
  input: ReturnType<typeof parseConnectSourceInput>,
  attempt: SourceConnectAttempt,
): {
  readonly guarded: KnowledgeSourceScope;
  readonly displayName: string;
  readonly confirmBroadFolder: boolean;
} {
  const typed = typedFileAsFilesScope(input.scope);
  attempt.scopeKind = typed.kind;
  attempt.typedFile = typed !== input.scope;
  // A typed file path is named after its folder, unless the request named the source itself.
  const rename = attempt.typedFile && !input.displayNameExplicit;
  return {
    guarded: guardConnectorSourcePath(typed, attempt.correlationId),
    displayName: rename ? derivedSourceDisplayName(typed) : input.displayName,
    confirmBroadFolder: input.confirmBroadFolder,
  };
}

// Canonicalize (realpath) then refuse denied locations and non-directory roots BEFORE
// touching the store. realpath resolves symlinks so a link into ~/.ssh cannot slip past.
function guardConnectorSourcePath(
  scope: KnowledgeSourceScope,
  correlationId: string | undefined,
): KnowledgeSourceScope {
  const canonical = canonicalizeScopeRoot(scope);
  const root = connectScopeRootPath(canonical);
  if (recordedSourceDenial(canonical, correlationId) !== undefined) {
    throw new SourceRefused(
      "denied-location",
      "Source path is in a denied location and cannot be indexed.",
    );
  }
  let stats: ReturnType<typeof statSync>;
  try {
    stats = statSync(root);
  } catch {
    throw unavailableSourcePath();
  }
  if (!stats.isDirectory()) {
    throw new SourceRefused("not-a-folder", "Source path must be an existing directory.");
  }
  if (canonical.kind === "files") {
    // Each picked or typed file passes the same deny list as the folder, so a credential file in
    // an ordinary folder is refused here instead of becoming a source that never reads. The folder is
    // allowed at this point, so the answer names the selection and not the location.
    if (recordedSelectedFileDenial(root, canonical.files, correlationId)) {
      throw new SourceRefused(
        "denied-file",
        "At least one selected file is not allowed and cannot be indexed.",
      );
    }
    assertFilesScopeSizeLimits(root, canonical.files);
  }
  return canonical;
}

// The stored source under its new root, after the same guards as a connect.
function guardedRebindScope(
  scope: KnowledgeSourceScope,
  rootPath: string,
  attempt: SourceConnectAttempt,
): KnowledgeSourceScope {
  attempt.scopeKind = scope.kind;
  return guardConnectorSourcePath(rebindScopeRoot(scope, rootPath), attempt.correlationId);
}

// Stable identity for connect-time dedup. Field-by-field (not JSON.stringify of the raw
// object) so the request body's key order cannot defeat the comparison, and built on the
// canonicalized scope so trailing-slash and symlink-alias spellings of the same folder fold
// together. Scopes that differ in globs, recursion, or file lists stay distinct sources.
//
// files scope: the array order has no logical meaning (unlike includeGlobs/excludeGlobs on
// folder/repository scopes where first-match-wins makes order semantically significant), so
// we sort before serializing. This ensures [a,b] and [b,a] map to the same identity and the
// idempotency check fires correctly on permuted re-connects.
function scopeIdentity(scope: KnowledgeSourceScope): string {
  const canonical = canonicalizeScopeRoot(scope);
  if (canonical.kind === "folder") {
    return JSON.stringify([
      "folder",
      canonical.rootPath,
      canonical.recursive,
      canonical.includeGlobs ?? null,
      canonical.excludeGlobs ?? null,
    ]);
  }
  if (canonical.kind === "repository") {
    return JSON.stringify([
      "repository",
      canonical.repositoryRoot,
      canonical.includeGlobs ?? null,
      canonical.excludeGlobs ?? null,
    ]);
  }
  return JSON.stringify([
    "files",
    canonical.rootPath,
    [...canonical.files].sort((a, b) => a.localeCompare(b)),
  ]);
}

async function refreshedCapsuleResponse(
  deps: UiHandlerDeps,
  env: ReturnType<typeof openStoreForDeps>,
  capsule: KnowledgeCapsule,
  status: 200 | 201,
  correlationId: string | undefined,
): Promise<RouteResult> {
  return {
    status,
    body: await buildCapsuleResponseBody(deps, env.store, env.dbPath, capsule.id, correlationId),
  };
}

export async function handleConnectLocalKnowledgeCapsule(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runSourceConnect(ctx, "connect", async (attempt) => {
    const { guarded, displayName, confirmBroadFolder } = guardedConnectInput(
      parseConnectSourceInput(await readJsonObject(ctx.req, ctx.correlationId)),
      attempt,
    );
    return withSourcePod(attempt, deps, async (env, capsule) => {
      // Idempotent connect: re-connecting an identical scope (double-click, trailing-slash or
      // symlink-alias spelling of the same folder) must not create a second source row — a
      // duplicate would double-index every document and double every grounded citation.
      const targetIdentity = scopeIdentity(guarded);
      const alreadyConnected = listCapsuleSources(env.store, capsule.id).some(
        (source) => scopeIdentity(source.scope) === targetIdentity,
      );
      if (alreadyConnected) {
        settleSourceConnect(attempt, { outcome: "already-connected" });
        return {
          status: 200,
          body: await buildCapsuleResponseBody(
            deps,
            env.store,
            env.dbPath,
            capsule.id,
            ctx.correlationId,
          ),
        };
      }
      const confirmation = requireSourceConfirmation(attempt, guarded, confirmBroadFolder);
      if (confirmation !== undefined) return confirmation;
      addSourceToCapsule(
        env.store,
        capsule.id,
        {
          id: randomUUID() as KnowledgeSourceId,
          displayName,
          tags: [],
          scope: guarded,
        },
        createSqliteAuditSink(env.store),
      );
      settleSourceConnect(attempt, { outcome: "connected", confirmed: confirmBroadFolder });
      return await refreshedCapsuleResponse(deps, env, capsule, 201, ctx.correlationId);
    });
  });
}

function sourceRemovalConflict(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
): RouteResult | undefined {
  const running = latestRunningJobId(store, capsuleId);
  if (
    isPodBeingIndexed(capsuleId) ||
    localKnowledgeIndexingRegistry.isActiveCapsule(String(capsuleId)) ||
    (running !== undefined && localKnowledgeIndexingRegistry.isActiveJob(running))
  ) {
    return running === undefined
      ? conflict("An indexing job is already running for this capsule.")
      : runningIndexingJobConflict(capsuleId, running);
  }
  return undefined;
}

export async function handleRemoveLocalKnowledgeCapsuleSource(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runSourceConnect(ctx, "remove", async (attempt) => {
    const sourceId = parseSourceId(ctx);
    const body = await readJsonObject(ctx.req, ctx.correlationId);
    if (body.confirm !== true) throw new InvalidRequest("Confirm removal of this source.");
    return withSourcePod(attempt, deps, (env, capsule) => {
      const busy = sourceRemovalConflict(env.store, capsule.id);
      if (busy !== undefined) {
        return Promise.resolve(refuseSourceConnect(attempt, "indexing-running", busy));
      }
      const source = listCapsuleSources(env.store, capsule.id).find(
        (entry) => entry.id === sourceId,
      );
      if (source === undefined) {
        return Promise.resolve(
          refuseSourceConnect(attempt, "source-not-found", notFound("Source not found.")),
        );
      }
      attempt.scopeKind = source.scope.kind;
      removeSourceFromCapsule(env.store, capsule.id, sourceId, createSqliteAuditSink(env.store), {
        interruptedJobId: latestRunningJobId(env.store, capsule.id),
      });
      settleSourceConnect(attempt, { outcome: "removed" });
      return Promise.resolve(actionResponse(capsule.id));
    });
  });
}

export async function handleDisconnectLocalKnowledgeCapsule(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runSourceConnect(ctx, "remove", async (attempt) => {
    const body = await readJsonObject(ctx.req, ctx.correlationId);
    if (body.confirm !== true) throw new InvalidRequest("Confirm removal of these documents.");
    const { resolveAtlassianSyncJobRegistry } = await import("./atlassian/syncService.js");
    const syncs = resolveAtlassianSyncJobRegistry(deps);
    return withSourcePod(attempt, deps, (env, capsule) => {
      const busy = sourceRemovalConflict(env.store, capsule.id);
      if (busy !== undefined)
        return Promise.resolve(refuseSourceConnect(attempt, "indexing-running", busy));
      if (syncs.hasActiveRunForCapsule(String(capsule.id))) {
        return Promise.resolve(
          refuseSourceConnect(
            attempt,
            "indexing-running",
            conflict("A sync is running for this capsule."),
          ),
        );
      }
      disconnectCapsuleSources(env.store, capsule.id);
      settleSourceConnect(attempt, { outcome: "removed" });
      return Promise.resolve(actionResponse(capsule.id));
    });
  });
}

export async function handleRebindLocalKnowledgeCapsuleSource(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runSourceConnect(ctx, "rebind", async (attempt) => {
    const sourceId = parseSourceId(ctx);
    const { rootPath, confirmBroadFolder } = parseRebindSourceInput(
      await readJsonObject(ctx.req, ctx.correlationId),
    );
    return withSourcePod(attempt, deps, async (env, capsule) => {
      const runningJobId = latestRunningJobId(env.store, capsule.id);
      if (runningJobId !== undefined) {
        const response = runningIndexingJobConflict(capsule.id, runningJobId);
        return refuseSourceConnect(attempt, "indexing-running", response);
      }
      const sources = listCapsuleSources(env.store, capsule.id);
      const source = sources.find((entry) => entry.id === sourceId);
      if (source === undefined) {
        const response = notFound(`Source not found: ${String(sourceId)}`);
        return refuseSourceConnect(attempt, "source-not-found", response);
      }
      const guarded = guardedRebindScope(source.scope, rootPath, attempt);
      const targetIdentity = scopeIdentity(guarded);
      const duplicate = sources.some(
        (entry) => entry.id !== sourceId && scopeIdentity(entry.scope) === targetIdentity,
      );
      if (duplicate) {
        const response = conflict(
          "Another source in this capsule already uses that root and scope.",
        );
        return refuseSourceConnect(attempt, "duplicate-source", response);
      }
      const moved = scopeIdentity(source.scope) !== targetIdentity;
      if (moved) {
        const confirmation = requireSourceConfirmation(attempt, guarded, confirmBroadFolder);
        if (confirmation !== undefined) return confirmation;
        persistSourceRootRebind(env.store, capsule, source, guarded);
      }
      settleSourceConnect(
        attempt,
        moved
          ? { outcome: "connected", confirmed: confirmBroadFolder }
          : { outcome: "already-connected" },
      );
      return await refreshedCapsuleResponse(deps, env, capsule, 200, ctx.correlationId);
    });
  });
}

export async function handleDeleteLocalKnowledgeCapsule(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runHandler(async () => {
    const capsuleId = parseCapsuleId(ctx);
    await readJsonObject(ctx.req, ctx.correlationId);
    const env = openStoreForDeps(deps);
    try {
      const result = deleteCapsule(env.store, capsuleId, createSqliteAuditSink(env.store));
      return deleteActionResponse(result);
    } finally {
      env.close();
    }
  });
}

async function readReindexRequest(
  ctx: RouteContext,
  capsuleId: KnowledgeCapsule["id"],
): Promise<CapsuleReindexRequest> {
  const body = await readJsonObject(ctx.req, ctx.correlationId);
  const request = validateCapsuleReindexRequest({ ...body, capsuleId });
  if (!request.ok) throw new InvalidRequest(request.errors.join(" "));
  return request.value;
}

async function reindexAdmittedCapsule(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  capsule: KnowledgeCapsule,
  request: CapsuleReindexRequest,
  admission: Extract<IndexingAdmission, { readonly signal: AbortSignal }>,
): Promise<RouteResult> {
  const { mode } = request;
  const force = isForcedReindex(request);
  // A forced run embeds everything again, so only it may move the pod to another model.
  const provider: ReindexProviderResolution = await (force
    ? resolveFullReindexModel(deps, store, capsule, ctx.correlationId)
    : resolveProcessingModel(deps, store, capsule, "refreshing", ctx.correlationId));
  if (!provider.ok) {
    const log = indexingRouteLog(capsule.id, ctx.correlationId);
    return refuseIndexingStart(log, provider.reason, processingModelConflict(provider));
  }
  const { resolved } = provider;
  const terminal = await runCapsuleIndexingJob(deps, store, resolved.capsule, {
    provider: resolved.provider,
    signal: admission.signal,
    mode,
    force,
    replacement: resolved.replacement,
    ...(admission.resumeJob !== undefined ? { resumeJob: admission.resumeJob } : {}),
    ...(ctx.correlationId === undefined ? {} : { correlationId: ctx.correlationId }),
  });
  return indexingCompletionResponse(
    resolved.capsule.id,
    terminal,
    "Capsule refresh failed. Review the capsule health diagnostics and job history for details.",
  );
}

export async function handleReindexLocalKnowledgeCapsule(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runHandler(async () => {
    const capsuleId = parseCapsuleId(ctx);
    const request = await readReindexRequest(ctx, capsuleId);
    const log = indexingRouteLog(capsuleId, ctx.correlationId);
    const env = openStoreForDeps(deps);
    try {
      const { capsule, refusal } = indexableCapsule(env.store, capsuleId, log, request);
      if (capsule === undefined) return refusal;
      const admission = admitReindex(env.store, capsule, request.resumeJobId, log);
      if (admission.refusal !== undefined) return admission.refusal;
      try {
        return await reindexAdmittedCapsule(ctx, deps, env.store, capsule, request, admission);
      } finally {
        endIndexingRun(capsule.id);
      }
    } finally {
      env.close();
    }
  });
}
