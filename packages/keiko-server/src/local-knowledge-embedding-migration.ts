// Changing the ONE central embedding model of all Knowledge Pods (#4821): status, the person's
// choice for every pod, the background shadow re-embed and the single cutover.
//
// The store's ACTIVE central model answers every pod question; the configuration names the TARGET.
// A migration is needed when they differ. The person chooses for EVERY pod: re-index, delete or
// leave. Deletion runs at once through ordinary pod deletion. Re-indexed pods are embedded into the
// shadow index while the old vectors keep answering; once all are ready, one transaction moves them
// and makes the target active. Pods left as they are are refused afterwards with "re-index
// required" by the central-model guard; they are never queried with a foreign model.

import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname } from "node:path";

import {
  DEFAULT_INDEXING_BATCH_SIZE,
  DEFAULT_INDEXING_CONCURRENCY,
  cancelEmbeddingMigration,
  createSqliteAuditSink,
  cutOverEmbeddingMigration,
  deleteCapsule,
  getCapsule,
  listCapsules,
  listEmbeddingMigrationPods,
  readActiveCentralEmbedding,
  readEmbeddingMigrationTarget,
  resolveActiveCentralEmbedding,
  resolveKnowledgeStorePath,
  resolveCapsuleModelUsePolicy,
  reembedPodIntoShadow,
  reopenChangedPods,
  isEmptyEmbeddingMigration,
  isPodBeingIndexed,
  isSameCentralModel,
  settleInterruptedEmbeddingMigration,
  startEmbeddingMigration,
  storedEmbeddingProviderMatches,
  waitUntilPodIsIdle,
  type CentralEmbeddingModel,
  type EmbeddingMigrationTarget,
  type EmbeddingMigrationPod,
  type KnowledgeStore,
} from "@oscharko-dev/keiko-local-knowledge";
import {
  validateEmbeddingMigrationCancelRequest,
  validateEmbeddingMigrationStartRequest,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-embedding-migration";
import { embeddingIdentityKey } from "@oscharko-dev/keiko-contracts/runtime/vector-index-port";
import {
  type EmbeddingMigrationPodRequest,
  type EmbeddingMigrationPodStatus,
  type EmbeddingMigrationRun,
  type EmbeddingMigrationModel,
  type EmbeddingMigrationStartRequest,
  type EmbeddingMigrationStatusResponse,
  type KnowledgeCapsuleId,
} from "@oscharko-dev/keiko-contracts";
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogEventEnvelope,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { causeChain, keikoStackFrames } from "@oscharko-dev/keiko-activity-log";
import type { ModelProviderConfig } from "@oscharko-dev/keiko-model-gateway";

import { correlationIdOrUnknown, UNKNOWN_CORRELATION_ID } from "./correlation.js";
import type { UiHandlerDeps } from "./deps.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "./diagnostics-log.js";
import { normalizedEndpointFingerprint } from "./embedding-provider-identity.js";
import { currentGatewayConfig } from "./redaction-secrets.js";
import {
  InvalidRequest,
  activeCentralEmbeddingModel,
  capsuleLogDigest,
  centralEmbeddingModel,
  centralModelDigest,
  configuredEmbeddingProviders,
  localKnowledgeEmbeddingAdapterForProvider,
  openStoreForDeps,
  readJsonObject,
  runHandler,
  verifiedNewCapsuleEmbeddingIdentity,
} from "./local-knowledge-handlers.js";
import { openKnowledgeStoreForDeps } from "./local-knowledge-store-open.js";
import { errorKindOf, getServerLogger } from "./observability/index.js";
import { processServerLogSink } from "./process-log-sink.js";
import { errorBody, type RouteContext, type RouteResult } from "./routes.js";
import { refusesPodSource } from "./local-knowledge-source-access.js";

// ─── Activity Log ────────────────────────────────────────────────────────────
const MIGRATION_OPERATION_BASE = {
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  category: "indexing",
  owner: "keiko-server",
  releaseImpact: "patch",
  failureClasses: ["embedding-migration"],
} as const;

const DIGEST_FIELD = {
  type: "string",
  dataClass: "digest",
  required: true,
  maxLength: 16,
} as const;
const COUNT_FIELD = { type: "integer", dataClass: "count", required: true } as const;

const MIGRATION_STARTED_OPERATION = defineActivityLogOperation({
  ...MIGRATION_OPERATION_BASE,
  op: "embedding-migration.started",
  emitter: "local-knowledge-embedding-migration.startMigration",
  fields: {
    targetModelDigest: DIGEST_FIELD,
    reindexPodCount: COUNT_FIELD,
    deletePodCount: COUNT_FIELD,
    leavePodCount: COUNT_FIELD,
  },
  causal: "correlation",
  lifecycle: "start",
  analyzerProjection: "timeline",
  proofIds: ["embedding-migration.started.line"],
});

// Adapter codes and persisted records are untrusted at the evidence boundary.
const POD_ERROR_KINDS = [
  "chunk-text-unavailable",
  "incomplete",
  "changed-during-migration",
  "shadow-identity-mismatch",
  "cancelled",
  "interrupted",
  "policy-denied",
  "source-refused",
  "unexpected",
  "target-changed",
  "target-not-configured",
  "CHUNKING_FAILED",
  "EMBEDDING_ADAPTER_FAILED",
  "INCOMPATIBLE_EMBEDDING_IDENTITY",
  "CANCELLED",
  "unknown",
] as const;

type PodErrorKind = (typeof POD_ERROR_KINDS)[number];

function podErrorKind(code: string): PodErrorKind {
  return POD_ERROR_KINDS.find((kind) => kind === code) ?? "unknown";
}

const MIGRATION_POD_STARTED_OPERATION = defineActivityLogOperation({
  ...MIGRATION_OPERATION_BASE,
  op: "embedding-migration.pod-started",
  emitter: "local-knowledge-embedding-migration.logPodStarted",
  fields: {
    capsuleIdDigest: DIGEST_FIELD,
    // A pod created while the change ran joins it without having been part of the start.
    joinedDuringRun: { type: "boolean", dataClass: "closed-enum", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  proofIds: ["embedding-migration.pod-started.line"],
});

const MIGRATION_POD_SETTLED_OPERATION = defineActivityLogOperation({
  ...MIGRATION_OPERATION_BASE,
  op: "embedding-migration.pod-settled",
  emitter: "local-knowledge-embedding-migration.logPodSettled",
  fields: {
    capsuleIdDigest: DIGEST_FIELD,
    podState: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["pending", "reindexing", "ready", "failed"],
    },
    chunkCount: COUNT_FIELD,
    embeddedCount: COUNT_FIELD,
    podErrorKind: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: POD_ERROR_KINDS,
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  proofIds: ["embedding-migration.pod-settled.line"],
});

const MIGRATION_ROUND_OPERATION = defineActivityLogOperation({
  ...MIGRATION_OPERATION_BASE,
  op: "embedding-migration.round",
  emitter: "local-knowledge-embedding-migration.needsAnotherRound",
  fields: { round: COUNT_FIELD, reopenedPodCount: COUNT_FIELD },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  proofIds: ["embedding-migration.round.line"],
});

const MIGRATION_WAITING_OPERATION = defineActivityLogOperation({
  ...MIGRATION_OPERATION_BASE,
  op: "embedding-migration.waiting",
  emitter: "local-knowledge-embedding-migration.waitForPod",
  fields: { capsuleIdDigest: DIGEST_FIELD },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  proofIds: ["embedding-migration.waiting.line"],
});

const MIGRATION_CUT_OVER_OPERATION = defineActivityLogOperation({
  ...MIGRATION_OPERATION_BASE,
  op: "embedding-migration.cut-over",
  emitter: "local-knowledge-embedding-migration.cutOver",
  fields: {
    activeModelDigest: DIGEST_FIELD,
    movedPodCount: COUNT_FIELD,
    leftPodCount: COUNT_FIELD,
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  proofIds: ["embedding-migration.cut-over.line"],
});

const REFUSAL_REASONS = [
  "no-central-model",
  "migration-not-needed",
  "undecided-pods",
  "unknown-pod",
  "target-preflight-failed",
  "target-not-configured",
  "no-migration",
  "pods-not-ready",
  "pods-being-indexed",
  "already-running",
  "pod-not-left-behind",
  "cancelled-while-starting",
  "target-changed",
  "run-changed",
] as const;
type MigrationRefusal = (typeof REFUSAL_REASONS)[number];

const MIGRATION_REFUSED_OPERATION = defineActivityLogOperation({
  ...MIGRATION_OPERATION_BASE,
  op: "embedding-migration.refused",
  emitter: "local-knowledge-embedding-migration.refuse",
  fields: {
    reason: { type: "string", dataClass: "closed-enum", required: true, values: REFUSAL_REASONS },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  proofIds: ["embedding-migration.refused.line"],
});

const MIGRATION_CANCELLED_OPERATION = defineActivityLogOperation({
  ...MIGRATION_OPERATION_BASE,
  op: "embedding-migration.cancelled",
  emitter: "local-knowledge-embedding-migration.cancelMigration",
  fields: { droppedShadowRowCount: COUNT_FIELD },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  proofIds: ["embedding-migration.cancelled.line"],
});

const MIGRATION_RUN_FAILED_OPERATION = defineActivityLogOperation({
  ...MIGRATION_OPERATION_BASE,
  op: "embedding-migration.run-failed",
  emitter: "local-knowledge-embedding-migration.reportRunFailure",
  fields: {
    // Set when one pod chosen for deletion could not be deleted and the change went on.
    capsuleIdDigest: { type: "string", dataClass: "digest", required: false, maxLength: 16 },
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
  proofIds: ["embedding-migration.run-failed.line"],
});

const BODY_FREE = { completeness: "complete", loss: "none" } as const;

// The correlation of a line about a change. A request that ends or settles a change it did not start
// names the start as its parent, so the timeline of the start holds that line too. A start that is
// unknown, or is this very request, is no link.
function changeCorrelation(
  correlationId: string,
  startCorrelationId: string | undefined,
): Pick<ActivityLogEventEnvelope, "correlationId" | "parentCorrelationId"> {
  const start = correlationIdOrUnknown(startCorrelationId);
  if (start === UNKNOWN_CORRELATION_ID || start === correlationId) return { correlationId };
  return { correlationId, parentCorrelationId: start };
}

function refuse(
  correlationId: string,
  reason: MigrationRefusal,
  response: RouteResult,
  startCorrelationId?: string,
): RouteResult {
  getServerLogger().warn(
    activityLogEvent(
      MIGRATION_REFUSED_OPERATION,
      {
        ...changeCorrelation(correlationId, startCorrelationId),
        status: response.status,
        errorKind: "conflict",
      },
      { reason, ...BODY_FREE },
    ),
  );
  return response;
}

function logPodStarted(
  correlationId: string,
  capsuleId: KnowledgeCapsuleId,
  joinedDuringRun: boolean,
): void {
  getServerLogger().info(
    activityLogEvent(
      MIGRATION_POD_STARTED_OPERATION,
      { correlationId },
      { capsuleIdDigest: capsuleLogDigest(capsuleId), joinedDuringRun, ...BODY_FREE },
    ),
  );
}

function logPodSettled(
  correlationId: string,
  pod: EmbeddingMigrationPod,
  startCorrelationId?: string,
): void {
  const level = pod.state === "failed" ? "warn" : "info";
  getServerLogger()[level](
    activityLogEvent(
      MIGRATION_POD_SETTLED_OPERATION,
      changeCorrelation(correlationId, startCorrelationId),
      {
        capsuleIdDigest: capsuleLogDigest(pod.capsuleId),
        podState: pod.state,
        chunkCount: pod.chunkCount,
        embeddedCount: pod.embeddedCount,
        ...(pod.errorCode === undefined ? {} : { podErrorKind: podErrorKind(pod.errorCode) }),
        ...BODY_FREE,
      },
    ),
  );
}

function reportRunFailure(
  deps: UiHandlerDeps,
  correlationId: string,
  error: unknown,
  keptPod?: KnowledgeCapsuleId,
): void {
  const kind = errorKindOf(error);
  getServerLogger().error(
    activityLogEvent(
      MIGRATION_RUN_FAILED_OPERATION,
      { correlationId, errorKind: "internal" },
      {
        ...(keptPod === undefined ? {} : { capsuleIdDigest: capsuleLogDigest(keptPod) }),
        failureKind: kind.length <= 64 ? kind : "unknown",
        frames: keikoStackFrames(error),
        causeChain: causeChain(error),
        ...BODY_FREE,
      },
    ),
  );
  // A pod that could not be deleted is no failed run: the log line above records it.
  if (keptPod !== undefined) return;
  emitServerDiagnostic(
    deps.diagnostics,
    serverDiagnosticFromError({
      correlationId,
      operation: "local-knowledge.embedding-migration",
      source: "local-knowledge.embedding-migration",
      error,
      summary: "A central embedding-model migration run failed.",
      redact: (message): string => String(deps.redactor(message)),
    }),
  );
}

// ─── Background run ──────────────────────────────────────────────────────────
//
// Every start has an id of its own from the moment it reserves its store, and the store record of the
// change carries it. The status names it, and a stop has to name it back: a window that still shows
// an earlier change can never stop, or drop the work of, a newer one.
interface MigrationRun extends EmbeddingMigrationRun {
  readonly controller: AbortController;
  readonly done: Promise<void>;
}

const RUNS = new Map<string, MigrationRun>();
// A start reserves its store before its first await, so two concurrent starts never both launch. A
// cancel that arrives while the start is still verifying the model marks its reservation, and the
// start then stops before it records anything.
interface MigrationReservation extends EmbeddingMigrationRun {
  readonly correlationId: string;
  cancelled: boolean;
}
const STARTING = new Map<string, MigrationReservation>();

function embeddingMigrationRunning(dbPath: string): boolean {
  return RUNS.has(dbPath) || STARTING.has(dbPath);
}

// The change the person sees: the one starting or running here, else the one whose record is open.
function describeModel(model: CentralEmbeddingModel): EmbeddingMigrationModel {
  const { modelId, vectorDimensions, vectorMetric } = model;
  return {
    modelId,
    ...(model.provider.startsWith("openai-compatible:") ? { provider: "openai-compatible" } : {}),
    ...(vectorDimensions === undefined ? {} : { vectorDimensions }),
    ...(vectorMetric === undefined ? {} : { vectorMetric }),
  };
}

function endedRunState(state: string | undefined): "failed" | "interrupted" {
  return state === "failed" ? "failed" : "interrupted";
}

function currentRun(store: KnowledgeStore, dbPath: string): EmbeddingMigrationRun | undefined {
  const live = STARTING.get(dbPath) ?? RUNS.get(dbPath);
  const record = readEmbeddingMigrationTarget(store);
  if (live !== undefined && live.id !== record?.runId) {
    return { id: live.id, target: live.target, state: "starting" };
  }
  if (record === undefined) return undefined;
  return {
    id: record.runId,
    target: describeModel(record.identity),
    startedAt: record.startedAt,
    state: live === undefined ? endedRunState(record.runState) : "running",
    ...(record.lastError === undefined ? {} : { lastError: podErrorKind(record.lastError) }),
  };
}

// Whether a new start can continue the open change: the configured model is still the recorded one on
// the same endpoint. Another one drops what was processed and starts over. Necessary, not sufficient:
// the start's preflight may still find another revision or vector space, and then it starts over too.
function keepsWorkField(
  target: CentralEmbeddingModel | undefined,
  recorded: CentralEmbeddingModel | undefined,
): Pick<EmbeddingMigrationStatusResponse, "keepsWork"> {
  if (recorded === undefined) return {};
  return { keepsWork: target !== undefined && isSameCentralModel(target, recorded) };
}

export interface EmbeddingSelectionImpact {
  readonly active: ReturnType<typeof readActiveCentralEmbedding>;
  readonly running: boolean;
  readonly podCount: number;
  readonly documentCount: number;
  readonly revision: string;
}

export function readEmbeddingSelectionImpact(deps: UiHandlerDeps): EmbeddingSelectionImpact {
  const opened = openKnowledgeStoreForDeps(deps, { recover: false });
  const { store, dbPath } = opened;
  try {
    const active = readActiveCentralEmbedding(store);
    const counts = countsByPod(store, "documents");
    const pods = listCapsules(store).map(({ id }) => ({
      id,
      count: counts.get(String(id)) ?? 0,
    }));
    return {
      active,
      running: embeddingMigrationRunning(dbPath),
      podCount: pods.length,
      documentCount: pods.reduce((total, { count }) => total + count, 0),
      revision: createHash("sha256")
        .update(JSON.stringify([active, pods]))
        .digest("hex"),
    };
  } finally {
    opened.close();
  }
}

export async function awaitEmbeddingMigrationRun(dbPath: string): Promise<void> {
  await RUNS.get(dbPath)?.done;
}

function targetProvider(deps: UiHandlerDeps, modelId: string): ModelProviderConfig | undefined {
  return configuredEmbeddingProviders(currentGatewayConfig(deps)).find(
    (provider) => provider.modelId === modelId,
  );
}

// The provider for the migration's verified target: the same model id AND the same endpoint the
// start verified. Content goes only to that endpoint; a configuration that moved the model to
// another endpoint since the start stops the run instead of re-routing stored text.
function verifiedTargetProvider(
  deps: UiHandlerDeps,
  identity: { readonly modelId: string; readonly provider: string },
): ModelProviderConfig | undefined {
  const provider = targetProvider(deps, identity.modelId);
  if (provider === undefined) return undefined;
  const configured = `openai-compatible:${normalizedEndpointFingerprint(provider.baseUrl)}`;
  return storedEmbeddingProviderMatches(identity.provider, configured) ? provider : undefined;
}

// A pod whose documents are being processed right now comes last: its text is still changing, and
// the others can be embedded meanwhile.
function nextPendingPod(
  store: KnowledgeStore,
  attempted: ReadonlySet<string>,
): EmbeddingMigrationPod | undefined {
  const pending = listEmbeddingMigrationPods(store).filter(
    (entry) =>
      entry.choice === "reindex" &&
      entry.state !== "ready" &&
      !attempted.has(String(entry.capsuleId)),
  );
  return pending.find((pod) => !isPodBeingIndexed(pod.capsuleId)) ?? pending[0];
}

// A waiting change has nothing else to record: without this line it would read like one that hangs.
async function waitForPod(
  capsuleId: KnowledgeCapsuleId,
  signal: AbortSignal,
  correlationId: string,
): Promise<void> {
  getServerLogger().info(
    activityLogEvent(
      MIGRATION_WAITING_OPERATION,
      { correlationId },
      { capsuleIdDigest: capsuleLogDigest(capsuleId), ...BODY_FREE },
    ),
  );
  await waitUntilPodIsIdle(capsuleId, signal);
}

// The change and an indexing run never write the same pod at once: the cutover waits for the run.
// A completed wait lets the run recheck the Pod's current shadow coverage.
async function waitForPodsBeingIndexed(
  store: KnowledgeStore,
  signal: AbortSignal,
  correlationId: string,
): Promise<boolean> {
  const busy = listEmbeddingMigrationPods(store).filter(
    (pod) => pod.choice === "reindex" && isPodBeingIndexed(pod.capsuleId),
  );
  await Promise.all(busy.map((pod) => waitForPod(pod.capsuleId, signal, correlationId)));
  return busy.length > 0;
}

// Whether this run's change is no longer the recorded one: another process replaced or ended it.
function overtaken(store: KnowledgeStore, runId: string): boolean {
  return readEmbeddingMigrationTarget(store)?.runId !== runId;
}

// Returns false when the verified target is no longer the configured endpoint: the run stops, its
// open pods are settled with that reason, and a new start verifies the endpoint again.
async function reembedPendingPods(run: {
  readonly deps: UiHandlerDeps;
  readonly store: KnowledgeStore;
  readonly identity: { readonly modelId: string; readonly provider: string };
  readonly attempted: Set<string>;
  readonly signal: AbortSignal;
  readonly correlationId: string;
  readonly runId: string;
  readonly enrolledAtStart: ReadonlySet<string>;
}): Promise<boolean> {
  const { deps, store, identity, attempted, signal, correlationId, runId, enrolledAtStart } = run;
  // Re-listed after every pod: a pod created meanwhile joins the migration and is embedded too.
  for (;;) {
    const pod = nextPendingPod(store, attempted);
    // An overtaken run stops here: publishing says why.
    if (pod === undefined || signal.aborted || overtaken(store, runId)) return true;
    if (isPodBeingIndexed(pod.capsuleId)) {
      await /* NOSONAR typescript:S9382 -- one pod at a time. */ waitForPod(
        pod.capsuleId,
        signal,
        correlationId,
      );
      continue;
    }
    // Resolved again before every pod: content only ever goes to the endpoint the start verified.
    const provider = verifiedTargetProvider(deps, identity);
    if (provider === undefined) {
      refuse(correlationId, "target-changed", { status: 409, body: {} });
      return false;
    }
    attempted.add(String(pod.capsuleId));
    logPodStarted(correlationId, pod.capsuleId, !enrolledAtStart.has(String(pod.capsuleId)));
    const settled =
      await /* NOSONAR typescript:S9382 -- one verified pod at a time. */ reembedPodIntoShadow(
        store,
        pod.capsuleId,
        {
          adapter: localKnowledgeEmbeddingAdapterForProvider(deps, provider),
          batchSize: DEFAULT_INDEXING_BATCH_SIZE,
          concurrency: DEFAULT_INDEXING_CONCURRENCY,
          now: Date.now,
          idSource: randomUUID,
          signal,
          runId,
          logSink: processServerLogSink(),
          logContext: { jobId: correlationId, capsuleIdDigest: capsuleLogDigest(pod.capsuleId) },
          sourceRefused: refusesPodSource(store, pod.capsuleId, correlationId),
        },
      );
    if (settled !== undefined) logPodSettled(correlationId, settled);
  }
}

function cutOver(
  store: KnowledgeStore,
  correlationId: string,
  startCorrelationId?: string,
): boolean {
  const result = cutOverEmbeddingMigration(store);
  if (!result.ok) {
    refuse(correlationId, result.reason, { status: 409, body: {} }, startCorrelationId);
    return false;
  }
  getServerLogger().info(
    activityLogEvent(
      MIGRATION_CUT_OVER_OPERATION,
      changeCorrelation(correlationId, startCorrelationId),
      {
        activeModelDigest: centralModelDigest(result.active.modelId),
        movedPodCount: result.movedPodCount,
        leftPodCount: result.leftPodCount,
        ...BODY_FREE,
      },
    ),
  );
  return true;
}

// Why a run ended before it could publish its change. A stop the person asked for is none of these.
type RunEndReason = "interrupted" | "target-changed" | "target-not-configured" | "unexpected";

// Pods that change while the run embeds others are embedded again, at most this many rounds.
const MAX_MIGRATION_ROUNDS = 3;

// The last round fails the pods that still changed, and each of them is on record with that reason.
function needsAnotherRound(
  store: KnowledgeStore,
  attempted: Set<string>,
  round: number,
  correlationId: string,
): boolean {
  const finalRound = round === MAX_MIGRATION_ROUNDS;
  const changed = reopenChangedPods(store, { finalRound });
  getServerLogger().info(
    activityLogEvent(
      MIGRATION_ROUND_OPERATION,
      { correlationId },
      { round, reopenedPodCount: finalRound ? 0 : changed.length, ...BODY_FREE },
    ),
  );
  for (const pod of changed) {
    if (finalRound) logPodSettled(correlationId, pod);
    else attempted.delete(String(pod.capsuleId));
  }
  return !finalRound && changed.length > 0;
}

function requiresHumanRetry(pod: EmbeddingMigrationPod): boolean {
  if (pod.state !== "failed") return false;
  return pod.errorCode !== "interrupted" && pod.errorCode !== "unexpected";
}

// A recovered run leaves the Pods that need a person's retry as attempted.
function refusedPodIds(
  enrolled: readonly EmbeddingMigrationPod[],
  recovering: boolean,
): Set<string> {
  const refused = recovering ? enrolled.filter(requiresHumanRetry) : [];
  return new Set(refused.map((pod) => String(pod.capsuleId)));
}

async function reembedAndCutOver(
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  identity: { readonly modelId: string; readonly provider: string },
  signal: AbortSignal,
  correlationId: string,
  runId: string,
  recovering: boolean,
): Promise<RunEndReason | undefined> {
  let round = 0;
  const isAborted = (): boolean => signal.aborted;
  // Every attempt stays recorded until an observed change reopens that Pod.
  const enrolled = listEmbeddingMigrationPods(store);
  const attempted = refusedPodIds(enrolled, recovering);
  const enrolledAtStart = new Set(enrolled.map((pod) => String(pod.capsuleId)));
  for (;;) {
    const reachable = await reembedPendingPods({
      deps,
      store,
      identity,
      attempted,
      signal,
      correlationId,
      runId,
      enrolledAtStart,
    });
    if (!reachable) return "target-changed";
    if (isAborted()) return undefined;
    // An overtaken run starts no new wait and reopens no pod of the other change.
    if (overtaken(store, runId)) break;
    // Waiting for an indexing run is no round of its own: what the run changed is counted below.
    if (await waitForPodsBeingIndexed(store, signal, correlationId)) continue;
    if (isAborted()) return undefined;
    if (overtaken(store, runId)) break;
    round += 1;
    if (!needsAnotherRound(store, attempted, round, correlationId)) break;
  }
  return publishChange(deps, store, identity, correlationId, runId);
}

function publishChange(
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  identity: { readonly modelId: string; readonly provider: string },
  correlationId: string,
  runId: string,
): RunEndReason | undefined {
  // Another process replaced or ended this run's change: nothing here is this run's to publish.
  if (overtaken(store, runId)) {
    refuse(correlationId, "run-changed", { status: 409, body: {} });
    return undefined;
  }
  // The configuration can move during the last embedding request: a cutover never publishes a
  // model that is no longer the central one on the verified endpoint, which would retire a working
  // index for one no question can use. The embedded passages are kept for a new start.
  if (targetNoLongerCentral(deps, identity)) {
    refuse(correlationId, "target-changed", { status: 409, body: {} });
    return "target-changed";
  }
  return cutOver(store, correlationId) ? undefined : "unexpected";
}

// Re-probe the saved endpoint before reading any stored text. Only this exact space can reuse
// the earlier shadow rows. A new endpoint or revision requires another confirmed start.
async function canResumeTarget(
  deps: UiHandlerDeps,
  { identity }: EmbeddingMigrationTarget,
): Promise<boolean> {
  const configured = centralEmbeddingModel(currentGatewayConfig(deps));
  if (configured?.provider !== identity.provider || configured.modelId !== identity.modelId)
    return false;
  const provider = verifiedTargetProvider(deps, identity);
  if (provider === undefined) return false;
  const checked = await verifiedNewCapsuleEmbeddingIdentity(deps, provider);
  return (
    checked.ok &&
    !targetNoLongerCentral(deps, identity) &&
    checked.identity.modelRevision === identity.modelRevision &&
    embeddingIdentityKey(checked.identity) === embeddingIdentityKey(identity)
  );
}

async function migrateStore(
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  signal: AbortSignal,
  correlationId: string,
  recovery: EmbeddingMigrationTarget | undefined,
): Promise<RunEndReason | undefined> {
  const target = readEmbeddingMigrationTarget(store);
  if (target === undefined) return undefined;
  if (recovery !== undefined) {
    if (target.runId !== recovery.runId) return undefined;
    const matches = await canResumeTarget(deps, recovery);
    if (signal.aborted || overtaken(store, target.runId)) return undefined;
    if (!matches) return "interrupted";
  }
  if (verifiedTargetProvider(deps, target.identity) === undefined) {
    refuse(correlationId, "target-not-configured", { status: 409, body: {} });
    return "target-not-configured";
  }
  return reembedAndCutOver(
    deps,
    store,
    target.identity,
    signal,
    correlationId,
    target.runId,
    recovery !== undefined,
  );
}

// Keep the run's own reason before a restart can mark the Pods as interrupted.
function settleOpenPods(
  store: KnowledgeStore,
  correlationId: string,
  reason: RunEndReason,
  runId: string,
  startCorrelationId?: string,
): void {
  for (const pod of settleInterruptedEmbeddingMigration(store, reason, runId)) {
    logPodSettled(correlationId, pod, startCorrelationId);
  }
}

// A run whose change another process replaced settles nothing: those pods are the other run's.
function settleOwnPods(
  store: KnowledgeStore,
  correlationId: string,
  runId: string | undefined,
  reason: RunEndReason,
): void {
  if (runId !== undefined) settleOpenPods(store, correlationId, reason, runId);
}

// The store that failed the run may refuse this write too; the next server start can recover.
function settleAfterFailure(
  deps: UiHandlerDeps,
  store: KnowledgeStore | undefined,
  correlationId: string,
  runId: string | undefined,
): void {
  if (store === undefined) return;
  try {
    settleOwnPods(store, correlationId, runId, "unexpected");
  } catch (error) {
    reportRunFailure(deps, correlationId, error);
  }
}

// Never rejects: opening the store, the run and closing the store each report a failure on the
// run's correlation, in occurrence order so a secondary close failure preserves the first error.
async function runMigration(
  deps: UiHandlerDeps,
  signal: AbortSignal,
  correlationId: string,
  recovery?: EmbeddingMigrationTarget,
): Promise<void> {
  let env: ReturnType<typeof openStoreForDeps> | undefined;
  let runId: string | undefined;
  try {
    env = openStoreForDeps(deps);
    runId = readEmbeddingMigrationTarget(env.store)?.runId;
    const reason = await migrateStore(deps, env.store, signal, correlationId, recovery);
    if (reason !== undefined) settleOwnPods(env.store, correlationId, runId, reason);
  } catch (error) {
    reportRunFailure(deps, correlationId, error);
    settleAfterFailure(deps, env?.store, correlationId, runId);
  }
  try {
    env?.close();
  } catch (error) {
    reportRunFailure(deps, correlationId, error);
  }
}

function launchRun(
  deps: UiHandlerDeps,
  dbPath: string,
  correlationId: string,
  { id, target }: EmbeddingMigrationRun,
  recovery?: EmbeddingMigrationTarget,
): void {
  const controller = new AbortController();
  const done = runMigration(deps, controller.signal, correlationId, recovery).finally(() => {
    if (RUNS.get(dbPath)?.controller === controller) RUNS.delete(dbPath);
  });
  RUNS.set(dbPath, { id, target, controller, done });
}

// ─── Status ──────────────────────────────────────────────────────────────────
function countsByPod(
  store: KnowledgeStore,
  table: "documents" | "chunks" | "vectors_shadow",
): ReadonlyMap<string, number> {
  const rows = store._internal.db
    .prepare(`SELECT capsule_id, COUNT(*) AS n FROM ${table} GROUP BY capsule_id`)
    .all();
  return new Map(rows.map((row) => [String(row.capsule_id), Number(row.n)]));
}

// A pod indexed with another model than the active one: it was left as it is in an earlier change
// and refuses questions until it is re-indexed or deleted. An empty pod has no index to refuse.
function isReindexRequired(
  capsule: ReturnType<typeof listCapsules>[number],
  chunkCount: number,
  active: CentralEmbeddingModel | undefined,
): boolean {
  return (
    chunkCount > 0 &&
    active !== undefined &&
    !isSameCentralModel(capsule.embeddingModelIdentity, active)
  );
}

interface PodStatusModels {
  readonly active: CentralEmbeddingModel | undefined;
  // The model a change moves to: the running change's own target. Otherwise the configured one, which
  // the next change the person starts would use.
  readonly target: CentralEmbeddingModel | undefined;
  readonly running: boolean;
  readonly starting: boolean;
}

// The pod's record counts its vectors only when it settles: while it is embedded, the shadow rows
// themselves are the progress the person sees.
function migrationFields(
  shadow: ReadonlyMap<string, number>,
  pod: EmbeddingMigrationPod | undefined,
  running: boolean,
): Partial<EmbeddingMigrationPodStatus> {
  if (pod === undefined) return {};
  const embeddedCount =
    pod.choice === "reindex" && (pod.state === "reindexing" || pod.state === "ready")
      ? (shadow.get(String(pod.capsuleId)) ?? 0)
      : pod.embeddedCount;
  const waiting = running && pod.choice === "reindex" && isPodBeingIndexed(pod.capsuleId);
  return {
    choice: pod.choice,
    state: pod.state,
    embeddedCount,
    ...(pod.errorCode === undefined ? {} : { errorCode: pod.errorCode }),
    ...(waiting ? { waitingForProcessing: true } : {}),
  };
}

function deniesExternalEmbeddings(capsule: ReturnType<typeof listCapsules>[number]): boolean {
  return resolveCapsuleModelUsePolicy(capsule).operations.externalEmbeddings === "deny";
}

function podStatuses(
  store: KnowledgeStore,
  models: PodStatusModels,
): readonly EmbeddingMigrationPodStatus[] {
  // A start that still checks its model has recorded nothing: any record is an earlier run's.
  const recorded = models.starting ? [] : listEmbeddingMigrationPods(store);
  const migration = new Map(recorded.map((pod) => [String(pod.capsuleId), pod]));
  const chunks = countsByPod(store, "chunks");
  const documents = countsByPod(store, "documents");
  const shadow = recorded.some((pod) => pod.choice === "reindex")
    ? countsByPod(store, "vectors_shadow")
    : new Map<string, number>();
  return listCapsules(store).map((capsule) => {
    const chunkCount = chunks.get(String(capsule.id)) ?? 0;
    const onTarget = isSameCentralModel(capsule.embeddingModelIdentity, models.target);
    return {
      capsuleId: String(capsule.id),
      displayName: capsule.displayName,
      documentCount: documents.get(String(capsule.id)) ?? 0,
      chunkCount,
      ...(isReindexRequired(capsule, chunkCount, models.active) ? { reindexRequired: true } : {}),
      ...(onTarget ? { onTargetModel: true } : {}),
      ...(deniesExternalEmbeddings(capsule) ? { externalEmbeddingsDenied: true } : {}),
      ...migrationFields(shadow, migration.get(String(capsule.id)), models.running),
    };
  });
}

// Only server startup recovers a lost run. Status and refused starts cannot publish a model.
export function recoverEmbeddingMigrationAtStartup(
  deps: UiHandlerDeps,
  correlationId: string,
): void {
  if (deps.uiDbPath === undefined || deps.uiDbPath.length === 0) return;
  try {
    const dbPath = resolveKnowledgeStorePath({ runtimeStateDir: dirname(deps.uiDbPath) });
    if (embeddingMigrationRunning(dbPath) || !existsSync(dbPath)) return;
    const opened = openKnowledgeStoreForDeps(deps, { recover: false });
    try {
      settleRunlessMigration(deps, opened.store, dbPath, correlationId);
    } finally {
      opened.close();
    }
  } catch (error) {
    reportRunFailure(deps, correlationId, error);
  }
}

// Read the start correlation before cutover clears the record it belongs to.
function settleRunlessMigration(
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  dbPath: string,
  correlationId: string,
): void {
  const recorded = readEmbeddingMigrationTarget(store);
  if (recorded === undefined) return;
  const start = recorded.startCorrelationId;
  if (isEmptyEmbeddingMigration(store)) {
    cutOver(store, correlationId, start);
    return;
  }
  // A crash during deletion can leave Pods without a recorded choice. Never infer one.
  const pods = listEmbeddingMigrationPods(store);
  if (
    recorded.runState !== "running" ||
    start === undefined ||
    pods.length !== listCapsules(store).length ||
    targetNoLongerCentral(deps, recorded.identity)
  ) {
    settleOpenPods(store, correlationId, "interrupted", recorded.runId, start);
    return;
  }
  logStarted(correlationId, recorded.identity.modelId, pods, start);
  launchRun(
    deps,
    dbPath,
    correlationId,
    {
      id: recorded.runId,
      target: { modelId: recorded.identity.modelId },
    },
    recorded,
  );
}

function targetField(
  target: CentralEmbeddingModel | undefined,
  verified: CentralEmbeddingModel | undefined,
): Pick<EmbeddingMigrationStatusResponse, "target"> {
  if (target === undefined) return {};
  // The confirmation belongs to the configured endpoint even when a legacy model ref matches by id.
  const source =
    verified?.modelId === target.modelId && verified.provider === target.provider
      ? verified
      : target;
  return { target: { ...describeModel(source), revision: targetRevision(target) } };
}

function changeNeeded(
  target: CentralEmbeddingModel | undefined,
  active: CentralEmbeddingModel | undefined,
): boolean {
  return target !== undefined && active !== undefined && !isSameCentralModel(target, active);
}

// A start that still checks its model has recorded nothing: an open record is an earlier run's.
function recordedTarget(store: KnowledgeStore, dbPath: string): CentralEmbeddingModel | undefined {
  return STARTING.has(dbPath) ? undefined : readEmbeddingMigrationTarget(store)?.identity;
}

// A start that has reserved its store and not yet launched a run is still checking the model.
function isStarting(dbPath: string): boolean {
  return STARTING.has(dbPath) && !RUNS.has(dbPath);
}

// Configuration names an endpoint. Only a verified target or a published index knows its space.
function shownTarget(
  running: boolean,
  target: CentralEmbeddingModel | undefined,
  recorded: CentralEmbeddingModel | undefined,
  active: CentralEmbeddingModel | undefined,
): CentralEmbeddingModel | undefined {
  return running ? (recorded ?? target) : resolvedTarget(target, recorded, active);
}

function resolvedTarget(
  target: CentralEmbeddingModel | undefined,
  recorded: CentralEmbeddingModel | undefined,
  active: CentralEmbeddingModel | undefined,
): CentralEmbeddingModel | undefined {
  if (target === undefined) return recorded;
  if (isSameCentralModel(target, recorded)) return recorded;
  return isSameCentralModel(target, active) ? active : target;
}

function startingField(starting: boolean): Pick<EmbeddingMigrationStatusResponse, "starting"> {
  return starting ? { starting: true } : {};
}

// The active model is reported as the store recorded it, even when it is no longer configured: a
// replaced model must still show as active, so the migration away from it is offered (#4821).
function migrationTotals(
  pods: readonly EmbeddingMigrationPodStatus[],
): NonNullable<EmbeddingMigrationStatusResponse["totals"]> {
  const chosen = pods.filter((pod) => pod.choice === "reindex");
  return {
    podCount: pods.length,
    readyPodCount: chosen.filter((pod) => pod.state === "ready").length,
    failedPodCount: chosen.filter((pod) => pod.state === "failed").length,
    documentCount: chosen.reduce((total, pod) => total + pod.documentCount, 0),
    chunkCount: chosen.reduce((total, pod) => total + pod.chunkCount, 0),
    embeddedCount: chosen.reduce((total, pod) => total + (pod.embeddedCount ?? 0), 0),
  };
}

function readyForCutover(pod: EmbeddingMigrationPodStatus): boolean {
  if (pod.choice === "leave") return true;
  return (
    pod.choice === "reindex" &&
    pod.state === "ready" &&
    pod.embeddedCount === pod.chunkCount &&
    pod.waitingForProcessing !== true
  );
}

function cutoverEligible(
  run: EmbeddingMigrationRun | undefined,
  starting: boolean,
  recorded: CentralEmbeddingModel | undefined,
  target: CentralEmbeddingModel | undefined,
  pods: readonly EmbeddingMigrationPodStatus[],
): boolean {
  if (run === undefined || starting || run.state === "failed") return false;
  return isSameCentralModel(recorded, target) && pods.every(readyForCutover);
}

export function embeddingMigrationStatus(
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  dbPath: string,
): EmbeddingMigrationStatusResponse {
  const running = embeddingMigrationRunning(dbPath);
  const config = currentGatewayConfig(deps);
  const target = centralEmbeddingModel(config);
  const guard = activeCentralEmbeddingModel(config, store);
  const active =
    target === undefined
      ? readActiveCentralEmbedding(store)
      : resolveActiveCentralEmbedding(store, target);
  const activeConfigured = isSameCentralModel(guard, active);
  const run = currentRun(store, dbPath);
  const recorded = recordedTarget(store, dbPath);
  const starting = isStarting(dbPath);
  // Pods are compared with the model that answers, which also names the endpoint an old record of
  // the active model may lack.
  const pods = podStatuses(store, {
    active: activeConfigured ? guard : active,
    target: shownTarget(running, target, recorded, activeConfigured ? guard : active),
    running,
    starting,
  });
  return {
    ...(active === undefined ? {} : { active: describeModel(active) }),
    activeConfigured,
    ...targetField(target, recorded ?? guard),
    needed: changeNeeded(target, active),
    running,
    ...startingField(starting),
    ...(run === undefined ? {} : { run }),
    ...keepsWorkField(target, recorded),
    pods,
    totals: migrationTotals(pods),
    canCutOver: cutoverEligible(run, starting, recorded, target, pods),
  };
}

function targetRevision(target: CentralEmbeddingModel): string {
  return centralModelDigest(JSON.stringify([target.modelId, target.provider]));
}

export async function handleGetEmbeddingMigration(
  _ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runHandler(() => {
    const env = openKnowledgeStoreForDeps(deps, { recover: false });
    try {
      return {
        status: 200,
        body: embeddingMigrationStatus(deps, env.store, env.dbPath),
      };
    } finally {
      env.close();
    }
  });
}

// ─── Start ───────────────────────────────────────────────────────────────────
function conflictResult(code: string, message: string): RouteResult {
  return { status: 409, body: errorBody(code, message) };
}

function parseStartRequest(body: unknown): EmbeddingMigrationStartRequest {
  const parsed = validateEmbeddingMigrationStartRequest(body);
  if (!parsed.ok) throw new InvalidRequest(parsed.errors.join(" "));
  return parsed.value;
}

// Every pod in the store needs exactly one choice; a choice for a pod that does not exist is
// refused, so the cutover can never strand an undecided pod.
function choicesRefusal(
  status: EmbeddingMigrationStatusResponse,
  choices: readonly EmbeddingMigrationPodRequest[],
): AnsweredRefusal | undefined {
  const known = new Map(status.pods.map((pod) => [pod.capsuleId, pod]));
  if (choices.some((choice) => !known.has(choice.capsuleId))) return "unknown-pod";
  if (choices.length !== known.size) return "undecided-pods";
  // As in the dialog, withdrawing permission invalidates a previous reindex choice.
  const withdrawn = choices.some(
    (choice) =>
      choice.choice === "reindex" && known.get(choice.capsuleId)?.externalEmbeddingsDenied === true,
  );
  return withdrawn ? "undecided-pods" : undefined;
}

function applyChoices(
  deps: UiHandlerDeps,
  correlationId: string,
  store: KnowledgeStore,
  target: Parameters<typeof startEmbeddingMigration>[1],
  choices: readonly EmbeddingMigrationPodRequest[],
  runId: string,
): readonly string[] {
  const deleting = choices
    .filter(({ choice }) => choice === "delete")
    .map(({ capsuleId }) => capsuleId as KnowledgeCapsuleId);
  const record = (
    kept: Parameters<typeof startEmbeddingMigration>[2],
    removed?: readonly KnowledgeCapsuleId[],
  ): void => {
    startEmbeddingMigration(store, target, kept, runId, correlationId, removed);
  };
  // The migration record is written first, in one transaction. Deletions follow one by one.
  record(
    choices.flatMap((choice) =>
      choice.choice === "delete"
        ? []
        : [{ capsuleId: choice.capsuleId as KnowledgeCapsuleId, choice: choice.choice }],
    ),
    deleting,
  );
  const notDeleted: string[] = [];
  for (const choice of choices) {
    if (choice.choice !== "delete") continue;
    const capsuleId = choice.capsuleId as KnowledgeCapsuleId;
    try {
      deleteCapsule(store, capsuleId, createSqliteAuditSink(store));
    } catch (error) {
      // The pod stays, left as it is, and the answer to the start names it. A pod that is gone
      // although deleting it threw (the audit line failed afterwards) needs neither.
      reportRunFailure(deps, correlationId, error, capsuleId);
      const kept = getCapsule(store, capsuleId);
      if (kept === undefined) continue;
      record([{ capsuleId, choice: "leave" }]);
      notDeleted.push(kept.displayName);
    }
  }
  return notDeleted;
}

function logStarted(
  correlationId: string,
  targetModelId: string,
  choices: readonly Pick<EmbeddingMigrationPodRequest, "choice">[],
  startCorrelationId?: string,
): void {
  const countOf = (kind: EmbeddingMigrationPodRequest["choice"]): number =>
    choices.filter((choice) => choice.choice === kind).length;
  getServerLogger().info(
    activityLogEvent(
      MIGRATION_STARTED_OPERATION,
      changeCorrelation(correlationId, startCorrelationId),
      {
        targetModelDigest: centralModelDigest(targetModelId),
        reindexPodCount: countOf("reindex"),
        deletePodCount: countOf("delete"),
        leavePodCount: countOf("leave"),
        ...BODY_FREE,
      },
    ),
  );
}

// The refusals a start or a stop answers itself. A failed model check brings its own answer, and the
// others only ever end a background run, which nobody waits for: the Activity Log names them.
type AnsweredRefusal = Exclude<
  MigrationRefusal,
  | "target-preflight-failed"
  | "target-not-configured"
  | "no-migration"
  | "pods-not-ready"
  | "pods-being-indexed"
>;

// One code per reason: a caller tells from the code alone what it has to repair.
const REFUSAL_RESPONSES: Readonly<
  Record<AnsweredRefusal, { readonly code: string; readonly message: string }>
> = {
  "already-running": {
    code: "MIGRATION_RUNNING",
    message: "A search model change is already running.",
  },
  "no-central-model": { code: "NO_EMBEDDING_MODEL", message: "No search model is configured." },
  "migration-not-needed": {
    code: "MIGRATION_NOT_NEEDED",
    message: "The configured search model is already active.",
  },
  "undecided-pods": {
    code: "MIGRATION_CHOICES_INCOMPLETE",
    message: "Choose whether to process again, delete or leave each Knowledge Pod as it is.",
  },
  "unknown-pod": {
    code: "MIGRATION_POD_UNKNOWN",
    message: "A chosen Knowledge Pod no longer exists. Check the choices and start again.",
  },
  "cancelled-while-starting": {
    code: "MIGRATION_CANCELLED",
    message: "The search model change was cancelled before it started.",
  },
  "pod-not-left-behind": {
    code: "MIGRATION_POD_NOT_LEFT_BEHIND",
    message: "You can process or delete pods here when they need to be processed again.",
  },
  "target-changed": {
    code: "MIGRATION_TARGET_CHANGED",
    message: "The search model changed since you chose. Review the change again.",
  },
  "run-changed": {
    code: "MIGRATION_RUN_CHANGED",
    message: "This search model change has already ended or was replaced by a newer one.",
  },
};

function refusalResponse(reason: AnsweredRefusal): RouteResult {
  const { code, message } = REFUSAL_RESPONSES[reason];
  return conflictResult(code, message);
}

// Without a model change, a run still repairs pods left behind by an earlier one: it re-indexes
// them onto the active model, which is then also the target. A repair touches only those pods:
// every other pod is already on the active model and must stay as it is, so a stale dialog can
// never re-embed or delete it. A chosen pod that is gone is choicesRefusal's to name.
function repairRefusal(
  status: EmbeddingMigrationStatusResponse,
  choices: readonly EmbeddingMigrationPodRequest[],
): AnsweredRefusal | undefined {
  if (status.needed) return undefined;
  const settled = new Set(
    status.pods.filter((pod) => pod.reindexRequired !== true).map((pod) => pod.capsuleId),
  );
  if (settled.size === status.pods.length) return "migration-not-needed";
  return choices.some((c) => c.choice !== "leave" && settled.has(c.capsuleId))
    ? "pod-not-left-behind"
    : undefined;
}

function startRefusal(
  deps: UiHandlerDeps,
  env: { readonly store: KnowledgeStore; readonly dbPath: string },
  request: EmbeddingMigrationStartRequest,
): { readonly refusal: AnsweredRefusal } | { readonly provider: ModelProviderConfig } {
  const choices = request.pods;
  if (RUNS.has(env.dbPath) || STARTING.has(env.dbPath)) return { refusal: "already-running" };
  const status = embeddingMigrationStatus(deps, env.store, env.dbPath);
  if (status.target === undefined) return { refusal: "no-central-model" };
  // The choices were made for the model the dialog showed; they never apply to another one.
  if (
    status.target.modelId !== request.targetModelId ||
    status.target.revision !== request.targetRevision
  ) {
    return { refusal: "target-changed" };
  }
  const refusal = repairRefusal(status, choices) ?? choicesRefusal(status, choices);
  if (refusal !== undefined) return { refusal };
  const provider = targetProvider(deps, status.target.modelId);
  return provider === undefined ? { refusal: "no-central-model" } : { provider };
}

// What changed while the start verified the model: a cancel, or pods created or deleted since the
// person chose, which would leave a pod undecided and the cutover refused for good.
function lateRefusal(
  deps: UiHandlerDeps,
  env: { readonly store: KnowledgeStore; readonly dbPath: string },
  choices: readonly EmbeddingMigrationPodRequest[],
  reservation: { readonly cancelled: boolean; readonly correlationId: string },
): AnsweredRefusal | undefined {
  if (reservation.cancelled) return "cancelled-while-starting";
  // A full re-index can move a pod left behind onto the active model meanwhile: a repair then
  // never deletes or re-embeds it on the strength of the stale dialog.
  const status = embeddingMigrationStatus(deps, env.store, env.dbPath);
  return repairRefusal(status, choices) ?? choicesRefusal(status, choices);
}

// The verified model must still be the central one, on the same endpoint: a configuration change
// during an await never lets the choices (deletions included) apply to a change the person did not
// confirm, stored text reach an unverified endpoint, or a cutover publish a model nobody can query.
function targetNoLongerCentral(
  deps: UiHandlerDeps,
  verified: { readonly modelId: string; readonly provider: string },
): boolean {
  if (!isSameCentralModel(centralEmbeddingModel(currentGatewayConfig(deps)), verified)) return true;
  return verifiedTargetProvider(deps, verified) === undefined;
}

async function startMigration(
  deps: UiHandlerDeps,
  correlationId: string,
  request: EmbeddingMigrationStartRequest,
): Promise<RouteResult> {
  const choices = request.pods;
  const env = openStoreForDeps(deps);
  let reserved = false;
  try {
    const checked = startRefusal(deps, env, request);
    if ("refusal" in checked) {
      return refuse(correlationId, checked.refusal, refusalResponse(checked.refusal));
    }
    // Only the start that reserved the store releases it: a refused second start never frees the
    // first one's reservation while that one's preflight is still awaiting.
    const reservation: MigrationReservation = {
      id: randomUUID(),
      target: { modelId: checked.provider.modelId },
      correlationId,
      cancelled: false,
    };
    STARTING.set(env.dbPath, reservation);
    reserved = true;
    const verified = await verifiedNewCapsuleEmbeddingIdentity(deps, checked.provider);
    if (!verified.ok) return refuse(correlationId, "target-preflight-failed", verified.result);
    if (targetNoLongerCentral(deps, verified.identity)) {
      return refuse(correlationId, "target-changed", refusalResponse("target-changed"));
    }
    const late = lateRefusal(deps, env, choices, reservation);
    if (late !== undefined) return refuse(correlationId, late, refusalResponse(late));
    logStarted(correlationId, checked.provider.modelId, choices);
    const { identity } = verified;
    // Pin the original model before a confirmed choice can change which model most Pods use.
    activeCentralEmbeddingModel(currentGatewayConfig(deps), env.store, { correlationId });
    const notDeleted = applyChoices(
      deps,
      correlationId,
      env.store,
      identity,
      choices,
      reservation.id,
    );
    launchRun(deps, env.dbPath, correlationId, reservation);
    const status = embeddingMigrationStatus(deps, env.store, env.dbPath);
    return {
      status: 202,
      body: notDeleted.length === 0 ? status : { ...status, notDeleted },
    };
  } finally {
    if (reserved) STARTING.delete(env.dbPath);
    env.close();
  }
}

export async function handleStartEmbeddingMigration(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runHandler(async () => {
    const request = parseStartRequest(await readJsonObject(ctx.req, ctx.correlationId));
    return startMigration(deps, correlationIdOrUnknown(ctx.correlationId), request);
  });
}

// ─── Cancel ──────────────────────────────────────────────────────────────────
function parseCancelRequest(body: unknown): string {
  const parsed = validateEmbeddingMigrationCancelRequest(body);
  if (!parsed.ok) throw new InvalidRequest(parsed.errors.join(" "));
  return parsed.value.runId;
}

// A start whose change a stop ended, and the shadow rows that went with it.
interface StoppedStart {
  readonly startCorrelationId: string | undefined;
  readonly droppedShadowRowCount: number;
}

function discardRecordedChange(store: KnowledgeStore): StoppedStart {
  const startCorrelationId = readEmbeddingMigrationTarget(store)?.startCorrelationId;
  return { startCorrelationId, ...cancelEmbeddingMigration(store) };
}

// Stops the named run and waits until it has ended. Returns each start it ended, or undefined when
// that run is not the open one any more: it cut over first, or a newer one replaced it.
async function stopRun(
  store: KnowledgeStore,
  dbPath: string,
  runId: string,
): Promise<readonly StoppedStart[] | undefined> {
  if (currentRun(store, dbPath)?.id !== runId) return undefined;
  const starting = STARTING.get(dbPath);
  if (starting?.id === runId) {
    // The start sees the mark after its check and records nothing. What an earlier, failed run left
    // open ends here too: the person stopped the change, not only its latest attempt. Without such a
    // record the shadow rows belong to a pod that is being moved on its own.
    starting.cancelled = true;
    const stopped = { startCorrelationId: starting.correlationId, droppedShadowRowCount: 0 };
    if (readEmbeddingMigrationTarget(store) === undefined) return [stopped];
    return [discardRecordedChange(store), stopped];
  }
  const run = RUNS.get(dbPath);
  run?.controller.abort();
  await run?.done;
  if (readEmbeddingMigrationTarget(store)?.runId !== runId) return undefined;
  return [discardRecordedChange(store)];
}

function logCancelled(correlationId: string, stopped: StoppedStart): void {
  getServerLogger().info(
    activityLogEvent(
      MIGRATION_CANCELLED_OPERATION,
      changeCorrelation(correlationId, stopped.startCorrelationId),
      { droppedShadowRowCount: stopped.droppedShadowRowCount, ...BODY_FREE },
    ),
  );
}

export async function handleCancelEmbeddingMigration(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runHandler(async () => {
    const correlationId = correlationIdOrUnknown(ctx.correlationId);
    const runId = parseCancelRequest(await readJsonObject(ctx.req, ctx.correlationId));
    const env = openStoreForDeps(deps);
    try {
      const stopped = await stopRun(env.store, env.dbPath, runId);
      if (stopped === undefined) {
        return refuse(correlationId, "run-changed", refusalResponse("run-changed"));
      }
      for (const start of stopped) logCancelled(correlationId, start);
      return {
        status: 200,
        body: embeddingMigrationStatus(deps, env.store, env.dbPath),
      };
    } finally {
      env.close();
    }
  });
}
