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

import {
  DEFAULT_INDEXING_BATCH_SIZE,
  DEFAULT_INDEXING_CONCURRENCY,
  cancelEmbeddingMigration,
  createSqliteAuditSink,
  cutOverEmbeddingMigration,
  deleteCapsule,
  listCapsules,
  listEmbeddingMigrationPods,
  readActiveCentralEmbedding,
  readEmbeddingMigrationTarget,
  reembedPodIntoShadow,
  reopenChangedPods,
  isEmptyEmbeddingMigration,
  settleInterruptedEmbeddingMigration,
  startEmbeddingMigration,
  storedEmbeddingProviderMatches,
  type EmbeddingMigrationPod,
  type KnowledgeStore,
} from "@oscharko-dev/keiko-local-knowledge";
import { validateEmbeddingMigrationStartRequest } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-embedding-migration";
import {
  type EmbeddingMigrationPodRequest,
  type EmbeddingMigrationPodStatus,
  type EmbeddingMigrationStartRequest,
  type EmbeddingMigrationStatusResponse,
  type KnowledgeCapsuleId,
} from "@oscharko-dev/keiko-contracts";
import {
  activityLogEvent,
  defineActivityLogOperation,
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
    podErrorKind: { type: "string", dataClass: "error-kind", required: false, maxLength: 64 },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  proofIds: ["embedding-migration.pod-settled.line"],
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
  "already-running",
  "pod-not-left-behind",
  "cancelled-while-starting",
  "target-changed",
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

function modelDigest(modelId: string): string {
  return createHash("sha256").update(modelId).digest("hex").slice(0, 16);
}

function refuse(
  correlationId: string,
  reason: MigrationRefusal,
  response: RouteResult,
): RouteResult {
  getServerLogger().warn(
    activityLogEvent(
      MIGRATION_REFUSED_OPERATION,
      { correlationId, status: response.status, errorKind: "conflict" },
      { reason, ...BODY_FREE },
    ),
  );
  return response;
}

function logPodSettled(correlationId: string, pod: EmbeddingMigrationPod): void {
  const level = pod.state === "failed" ? "warn" : "info";
  getServerLogger()[level](
    activityLogEvent(
      MIGRATION_POD_SETTLED_OPERATION,
      { correlationId },
      {
        capsuleIdDigest: capsuleLogDigest(pod.capsuleId),
        podState: pod.state,
        chunkCount: pod.chunkCount,
        embeddedCount: pod.embeddedCount,
        ...(pod.errorCode === undefined ? {} : { podErrorKind: pod.errorCode.slice(0, 64) }),
        ...BODY_FREE,
      },
    ),
  );
}

function reportRunFailure(deps: UiHandlerDeps, correlationId: string, error: unknown): void {
  const kind = errorKindOf(error);
  getServerLogger().error(
    activityLogEvent(
      MIGRATION_RUN_FAILED_OPERATION,
      { correlationId, errorKind: "internal" },
      {
        failureKind: kind.length <= 64 ? kind : "unknown",
        frames: keikoStackFrames(error),
        causeChain: causeChain(error),
        ...BODY_FREE,
      },
    ),
  );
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
interface MigrationRun {
  readonly controller: AbortController;
  readonly done: Promise<void>;
}

const RUNS = new Map<string, MigrationRun>();
// A start reserves its store before its first await, so two concurrent starts never both launch. A
// cancel that arrives while the start is still verifying the model marks its reservation, and the
// start then stops before it records anything.
const STARTING = new Map<string, { cancelled: boolean }>();

function embeddingMigrationRunning(dbPath: string): boolean {
  return RUNS.has(dbPath) || STARTING.has(dbPath);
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
    const pods = listCapsules(store).map(({ id }) => ({
      id,
      count: countFor(store, "documents", id),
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

// Returns false when the verified target is no longer the configured endpoint: the run stops and
// its pods stay pending for a new start, which verifies the endpoint again.
async function reembedPendingPods(
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  identity: { readonly modelId: string; readonly provider: string },
  signal: AbortSignal,
  correlationId: string,
): Promise<boolean> {
  const attempted = new Set<string>();
  // Re-listed after every pod: a pod created meanwhile joins the migration and is embedded too.
  for (;;) {
    const pod = listEmbeddingMigrationPods(store).find(
      (entry) =>
        entry.choice === "reindex" &&
        entry.state !== "ready" &&
        !attempted.has(String(entry.capsuleId)),
    );
    if (pod === undefined || signal.aborted) return true;
    // Resolved again before every pod: content only ever goes to the endpoint the start verified.
    const provider = verifiedTargetProvider(deps, identity);
    if (provider === undefined) {
      refuse(correlationId, "target-changed", { status: 409, body: {} });
      return false;
    }
    attempted.add(String(pod.capsuleId));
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
          logSink: processServerLogSink(),
          logContext: { jobId: correlationId, capsuleIdDigest: capsuleLogDigest(pod.capsuleId) },
        },
      );
    if (settled !== undefined) logPodSettled(correlationId, settled);
  }
}

function cutOver(store: KnowledgeStore, correlationId: string): void {
  const result = cutOverEmbeddingMigration(store);
  if (!result.ok) {
    refuse(correlationId, result.reason, { status: 409, body: {} });
    return;
  }
  getServerLogger().info(
    activityLogEvent(
      MIGRATION_CUT_OVER_OPERATION,
      { correlationId },
      {
        activeModelDigest: modelDigest(result.active.modelId),
        movedPodCount: result.movedPodCount,
        leftPodCount: result.leftPodCount,
        ...BODY_FREE,
      },
    ),
  );
}

// Pods that change while the run embeds others are embedded again, at most this many rounds.
const MAX_MIGRATION_ROUNDS = 3;

async function reembedAndCutOver(
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  identity: { readonly modelId: string; readonly provider: string },
  signal: AbortSignal,
  correlationId: string,
): Promise<void> {
  for (let round = 1; round <= MAX_MIGRATION_ROUNDS; round += 1) {
    const reachable = await reembedPendingPods(deps, store, identity, signal, correlationId);
    if (!reachable || signal.aborted) return;
    const reopened = reopenChangedPods(store, { finalRound: round === MAX_MIGRATION_ROUNDS });
    if (reopened === 0 || round === MAX_MIGRATION_ROUNDS) break;
  }
  // The configuration can move during the last embedding request: a cutover never publishes a
  // model that is no longer the central one on the verified endpoint, which would retire a working
  // index for one no question can use. The pods stay ready for a new start.
  if (targetNoLongerCentral(deps, identity)) {
    refuse(correlationId, "target-changed", { status: 409, body: {} });
    return;
  }
  cutOver(store, correlationId);
}

async function migrateStore(
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  signal: AbortSignal,
  correlationId: string,
): Promise<void> {
  const target = readEmbeddingMigrationTarget(store);
  if (target === undefined) return;
  if (verifiedTargetProvider(deps, target.identity) === undefined) {
    refuse(correlationId, "target-not-configured", { status: 409, body: {} });
    return;
  }
  await reembedAndCutOver(deps, store, target.identity, signal, correlationId);
}

// Never rejects: opening the store, the run and closing the store each report a failure on the
// run's correlation. A failed close after a failed run keeps the run's error as the reported one.
async function runMigration(
  deps: UiHandlerDeps,
  signal: AbortSignal,
  correlationId: string,
): Promise<void> {
  let env: ReturnType<typeof openStoreForDeps> | undefined;
  let failed = false;
  try {
    env = openStoreForDeps(deps);
    await migrateStore(deps, env.store, signal, correlationId);
  } catch (error) {
    failed = true;
    reportRunFailure(deps, correlationId, error);
  }
  try {
    env?.close();
  } catch (error) {
    if (!failed) reportRunFailure(deps, correlationId, error);
  }
}

function launchRun(deps: UiHandlerDeps, dbPath: string, correlationId: string): void {
  const controller = new AbortController();
  const done = runMigration(deps, controller.signal, correlationId).finally(() => {
    if (RUNS.get(dbPath)?.controller === controller) RUNS.delete(dbPath);
  });
  RUNS.set(dbPath, { controller, done });
}

// ─── Status ──────────────────────────────────────────────────────────────────
function countFor(store: KnowledgeStore, table: "documents" | "chunks", capsuleId: string): number {
  const row = store._internal.db
    .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE capsule_id = :c`)
    .get({ c: capsuleId }) as { readonly n: number };
  return row.n;
}

// A pod indexed with another model than the active one: it was left as it is in an earlier change
// and refuses questions until it is re-indexed or deleted. An empty pod has no index to refuse.
function isReindexRequired(
  capsule: ReturnType<typeof listCapsules>[number],
  chunkCount: number,
  active: { readonly modelId: string; readonly provider: string } | undefined,
): boolean {
  return (
    chunkCount > 0 && active !== undefined && !sameModel(capsule.embeddingModelIdentity, active)
  );
}

function podStatuses(
  store: KnowledgeStore,
  active: { readonly modelId: string; readonly provider: string } | undefined,
): readonly EmbeddingMigrationPodStatus[] {
  const migration = new Map(
    listEmbeddingMigrationPods(store).map((pod) => [String(pod.capsuleId), pod]),
  );
  return listCapsules(store).map((capsule) => {
    const pod = migration.get(String(capsule.id));
    const chunkCount = countFor(store, "chunks", String(capsule.id));
    return {
      capsuleId: String(capsule.id),
      displayName: capsule.displayName,
      documentCount: countFor(store, "documents", String(capsule.id)),
      chunkCount,
      ...(isReindexRequired(capsule, chunkCount, active) ? { reindexRequired: true } : {}),
      ...(pod === undefined
        ? {}
        : {
            choice: pod.choice,
            state: pod.state,
            embeddedCount: pod.embeddedCount,
            ...(pod.errorCode === undefined ? {} : { errorCode: pod.errorCode }),
          }),
    };
  });
}

function sameModel(
  left: { readonly modelId: string; readonly provider: string } | undefined,
  right: { readonly modelId: string; readonly provider: string } | undefined,
): boolean {
  if (left === undefined || right === undefined) return false;
  return left.modelId === right.modelId && left.provider === right.provider;
}

// A record whose run is gone is settled before it is reported: one with no pod left completes with
// a logged cutover (nothing is left to re-index), any other has its open pods marked interrupted.
function settleRunlessMigration(store: KnowledgeStore, correlationId: string): void {
  if (isEmptyEmbeddingMigration(store)) {
    cutOver(store, correlationId);
    return;
  }
  settleInterruptedEmbeddingMigration(store);
}

// The active model is reported as the store recorded it, even when it is no longer configured: a
// replaced model must still show as active, so the migration away from it is offered (#4821).
export function embeddingMigrationStatus(
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  dbPath: string,
  correlationId: string = UNKNOWN_CORRELATION_ID,
): EmbeddingMigrationStatusResponse {
  const running = embeddingMigrationRunning(dbPath);
  if (!running) settleRunlessMigration(store, correlationId);
  const config = currentGatewayConfig(deps);
  const target = centralEmbeddingModel(config);
  const guard = activeCentralEmbeddingModel(config, store);
  const active = readActiveCentralEmbedding(store);
  return {
    ...(active === undefined ? {} : { active: { modelId: active.modelId } }),
    activeConfigured: sameModel(guard, active),
    ...(target === undefined ? {} : { target: { modelId: target.modelId } }),
    needed: target !== undefined && active !== undefined && !sameModel(target, active),
    running,
    pods: podStatuses(store, active),
  };
}

export async function handleGetEmbeddingMigration(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runHandler(() => {
    const env = openStoreForDeps(deps);
    const correlationId = correlationIdOrUnknown(ctx.correlationId);
    try {
      return {
        status: 200,
        body: embeddingMigrationStatus(deps, env.store, env.dbPath, correlationId),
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
  store: KnowledgeStore,
  choices: readonly EmbeddingMigrationPodRequest[],
): MigrationRefusal | undefined {
  const known = new Set(listCapsules(store).map((capsule) => String(capsule.id)));
  if (choices.some((choice) => !known.has(choice.capsuleId))) return "unknown-pod";
  return choices.length === known.size ? undefined : "undecided-pods";
}

function applyChoices(
  store: KnowledgeStore,
  target: Parameters<typeof startEmbeddingMigration>[1],
  choices: readonly EmbeddingMigrationPodRequest[],
): void {
  // The migration record is written first, in one transaction. Deletions follow one by one: a
  // deletion that fails leaves its pod undecided, which the cutover refuses, never a lost record.
  startEmbeddingMigration(
    store,
    target,
    choices.flatMap((choice) =>
      choice.choice === "delete"
        ? []
        : [{ capsuleId: choice.capsuleId as KnowledgeCapsuleId, choice: choice.choice }],
    ),
  );
  for (const choice of choices) {
    if (choice.choice === "delete") {
      deleteCapsule(store, choice.capsuleId as KnowledgeCapsuleId, createSqliteAuditSink(store));
    }
  }
}

function logStarted(
  correlationId: string,
  targetModelId: string,
  choices: readonly EmbeddingMigrationPodRequest[],
): void {
  const countOf = (kind: EmbeddingMigrationPodRequest["choice"]): number =>
    choices.filter((choice) => choice.choice === kind).length;
  getServerLogger().info(
    activityLogEvent(
      MIGRATION_STARTED_OPERATION,
      { correlationId },
      {
        targetModelDigest: modelDigest(targetModelId),
        reindexPodCount: countOf("reindex"),
        deletePodCount: countOf("delete"),
        leavePodCount: countOf("leave"),
        ...BODY_FREE,
      },
    ),
  );
}

const REFUSAL_RESPONSES: Partial<
  Record<MigrationRefusal, { readonly code: string; readonly message: string }>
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
    code: "MIGRATION_CHOICES_INCOMPLETE",
    message: "Choose whether to process again, delete or leave each Knowledge Pod as it is.",
  },
  "cancelled-while-starting": {
    code: "MIGRATION_CANCELLED",
    message: "The search model change was cancelled before it started.",
  },
  "pod-not-left-behind": {
    code: "MIGRATION_CHOICES_INCOMPLETE",
    message: "You can process or delete pods here when they need to be processed again.",
  },
  "target-not-configured": {
    code: "NO_EMBEDDING_MODEL",
    message: "The new search model is not configured.",
  },
  "target-changed": {
    code: "MIGRATION_TARGET_CHANGED",
    message: "The search model changed since you chose. Review the change again.",
  },
};

function refusalResponse(reason: MigrationRefusal): RouteResult {
  const response = REFUSAL_RESPONSES[reason] ?? {
    code: "MIGRATION_REFUSED",
    message: "The search model change was refused.",
  };
  return conflictResult(response.code, response.message);
}

// Without a model change, a run still repairs pods left behind by an earlier one: it re-indexes
// them onto the active model, which is then also the target. A repair touches only those pods:
// every other pod is already on the active model and must stay as it is, so a stale dialog can
// never re-embed or delete it.
function repairRefusal(
  status: EmbeddingMigrationStatusResponse,
  choices: readonly EmbeddingMigrationPodRequest[],
): MigrationRefusal | undefined {
  if (status.needed) return undefined;
  const leftBehind = new Set(
    status.pods.filter((pod) => pod.reindexRequired === true).map((pod) => pod.capsuleId),
  );
  if (leftBehind.size === 0) return "migration-not-needed";
  return choices.some((c) => c.choice !== "leave" && !leftBehind.has(c.capsuleId))
    ? "pod-not-left-behind"
    : undefined;
}

function startRefusal(
  deps: UiHandlerDeps,
  env: { readonly store: KnowledgeStore; readonly dbPath: string },
  request: EmbeddingMigrationStartRequest,
): { readonly refusal: MigrationRefusal } | { readonly provider: ModelProviderConfig } {
  const choices = request.pods;
  if (RUNS.has(env.dbPath) || STARTING.has(env.dbPath)) return { refusal: "already-running" };
  const status = embeddingMigrationStatus(deps, env.store, env.dbPath);
  if (status.target === undefined) return { refusal: "no-central-model" };
  // The choices were made for the model the dialog showed; they never apply to another one.
  if (status.target.modelId !== request.targetModelId) return { refusal: "target-changed" };
  const refusal = repairRefusal(status, choices) ?? choicesRefusal(env.store, choices);
  if (refusal !== undefined) return { refusal };
  const provider = targetProvider(deps, status.target.modelId);
  return provider === undefined ? { refusal: "target-not-configured" } : { provider };
}

// What changed while the start verified the model: a cancel, or pods created or deleted since the
// person chose, which would leave a pod undecided and the cutover refused for good.
function lateRefusal(
  deps: UiHandlerDeps,
  env: { readonly store: KnowledgeStore; readonly dbPath: string },
  choices: readonly EmbeddingMigrationPodRequest[],
  reservation: { readonly cancelled: boolean },
): MigrationRefusal | undefined {
  if (reservation.cancelled) return "cancelled-while-starting";
  // A full re-index can move a pod left behind onto the active model meanwhile: a repair then
  // never deletes or re-embeds it on the strength of the stale dialog.
  const status = embeddingMigrationStatus(deps, env.store, env.dbPath);
  return repairRefusal(status, choices) ?? choicesRefusal(env.store, choices);
}

// The verified model must still be the central one, on the same endpoint: a configuration change
// during an await never lets the choices (deletions included) apply to a change the person did not
// confirm, stored text reach an unverified endpoint, or a cutover publish a model nobody can query.
function targetNoLongerCentral(
  deps: UiHandlerDeps,
  verified: { readonly modelId: string; readonly provider: string },
): boolean {
  if (!sameModel(centralEmbeddingModel(currentGatewayConfig(deps)), verified)) return true;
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
    const reservation = { cancelled: false };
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
    applyChoices(env.store, verified.identity, choices);
    launchRun(deps, env.dbPath, correlationId);
    return {
      status: 202,
      body: embeddingMigrationStatus(deps, env.store, env.dbPath, correlationId),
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
export async function handleCancelEmbeddingMigration(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runHandler(async () => {
    const correlationId = correlationIdOrUnknown(ctx.correlationId);
    const env = openStoreForDeps(deps);
    try {
      const run = RUNS.get(env.dbPath);
      const starting = STARTING.get(env.dbPath);
      if (starting !== undefined) starting.cancelled = true;
      run?.controller.abort();
      await run?.done;
      const { droppedShadowRowCount } = cancelEmbeddingMigration(env.store);
      getServerLogger().info(
        activityLogEvent(
          MIGRATION_CANCELLED_OPERATION,
          { correlationId },
          { droppedShadowRowCount, ...BODY_FREE },
        ),
      );
      return {
        status: 200,
        body: embeddingMigrationStatus(deps, env.store, env.dbPath, correlationId),
      };
    } finally {
      env.close();
    }
  });
}
