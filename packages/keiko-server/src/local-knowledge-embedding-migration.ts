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
  settleInterruptedEmbeddingMigration,
  startEmbeddingMigration,
  type EmbeddingMigrationPod,
  type KnowledgeStore,
} from "@oscharko-dev/keiko-local-knowledge";
import { validateEmbeddingMigrationStartRequest } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-embedding-migration";
import {
  type EmbeddingMigrationPodRequest,
  type EmbeddingMigrationPodStatus,
  type EmbeddingMigrationStatusResponse,
  type KnowledgeCapsuleId,
} from "@oscharko-dev/keiko-contracts";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { causeChain, keikoStackFrames } from "@oscharko-dev/keiko-activity-log";
import type { ModelProviderConfig } from "@oscharko-dev/keiko-model-gateway";

import { correlationIdOrUnknown } from "./correlation.js";
import type { UiHandlerDeps } from "./deps.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "./diagnostics-log.js";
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

export async function awaitEmbeddingMigrationRun(dbPath: string): Promise<void> {
  await RUNS.get(dbPath)?.done;
}

function targetProvider(deps: UiHandlerDeps, modelId: string): ModelProviderConfig | undefined {
  return configuredEmbeddingProviders(currentGatewayConfig(deps)).find(
    (provider) => provider.modelId === modelId,
  );
}

async function reembedPendingPods(
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  provider: ModelProviderConfig,
  signal: AbortSignal,
  correlationId: string,
): Promise<void> {
  const adapter = localKnowledgeEmbeddingAdapterForProvider(deps, provider);
  const attempted = new Set<string>();
  // Re-listed after every pod: a pod created meanwhile joins the migration and is embedded too.
  for (;;) {
    const pod = listEmbeddingMigrationPods(store).find(
      (entry) =>
        entry.choice === "reindex" &&
        entry.state !== "ready" &&
        !attempted.has(String(entry.capsuleId)),
    );
    if (pod === undefined || signal.aborted) return;
    attempted.add(String(pod.capsuleId));
    const settled = await reembedPodIntoShadow(store, pod.capsuleId, {
      adapter,
      batchSize: DEFAULT_INDEXING_BATCH_SIZE,
      concurrency: DEFAULT_INDEXING_CONCURRENCY,
      now: Date.now,
      idSource: randomUUID,
      signal,
      logSink: processServerLogSink(),
      logContext: { jobId: correlationId, capsuleIdDigest: capsuleLogDigest(pod.capsuleId) },
    });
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
  provider: ModelProviderConfig,
  signal: AbortSignal,
  correlationId: string,
): Promise<void> {
  for (let round = 1; round <= MAX_MIGRATION_ROUNDS; round += 1) {
    await reembedPendingPods(deps, store, provider, signal, correlationId);
    if (signal.aborted) return;
    const reopened = reopenChangedPods(store, { finalRound: round === MAX_MIGRATION_ROUNDS });
    if (reopened === 0 || round === MAX_MIGRATION_ROUNDS) break;
  }
  cutOver(store, correlationId);
}

async function runMigration(
  deps: UiHandlerDeps,
  signal: AbortSignal,
  correlationId: string,
): Promise<void> {
  const env = openStoreForDeps(deps);
  try {
    const target = readEmbeddingMigrationTarget(env.store);
    if (target === undefined) return;
    const provider = targetProvider(deps, target.identity.modelId);
    if (provider === undefined) {
      refuse(correlationId, "target-not-configured", { status: 409, body: {} });
      return;
    }
    await reembedAndCutOver(deps, env.store, provider, signal, correlationId);
  } catch (error) {
    reportRunFailure(deps, correlationId, error);
  } finally {
    env.close();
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

// The active model is reported as the store recorded it, even when it is no longer configured: a
// replaced model must still show as active, so the migration away from it is offered (#4821).
export function embeddingMigrationStatus(
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  dbPath: string,
): EmbeddingMigrationStatusResponse {
  const config = currentGatewayConfig(deps);
  const target = centralEmbeddingModel(config);
  const guard = activeCentralEmbeddingModel(config, store);
  const active = readActiveCentralEmbedding(store);
  const running = RUNS.has(dbPath) || STARTING.has(dbPath);
  if (!running) settleInterruptedEmbeddingMigration(store);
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
  _ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runHandler(() => {
    const env = openStoreForDeps(deps);
    try {
      return { status: 200, body: embeddingMigrationStatus(deps, env.store, env.dbPath) };
    } finally {
      env.close();
    }
  });
}

// ─── Start ───────────────────────────────────────────────────────────────────
function conflictResult(code: string, message: string): RouteResult {
  return { status: 409, body: errorBody(code, message) };
}

function parseStartRequest(body: unknown): readonly EmbeddingMigrationPodRequest[] {
  const parsed = validateEmbeddingMigrationStartRequest(body);
  if (!parsed.ok) throw new InvalidRequest(parsed.errors.join(" "));
  return parsed.value.pods;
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
    message: "An embedding-model change is already running.",
  },
  "no-central-model": { code: "NO_EMBEDDING_MODEL", message: "No embedding model is configured." },
  "migration-not-needed": {
    code: "MIGRATION_NOT_NEEDED",
    message: "The configured embedding model is already the active one.",
  },
  "undecided-pods": {
    code: "MIGRATION_CHOICES_INCOMPLETE",
    message: "Choose re-index, delete or leave for every Knowledge Pod.",
  },
  "unknown-pod": {
    code: "MIGRATION_CHOICES_INCOMPLETE",
    message: "Choose re-index, delete or leave for every Knowledge Pod.",
  },
  "cancelled-while-starting": {
    code: "MIGRATION_CANCELLED",
    message: "The embedding-model change was cancelled before it started.",
  },
  "pod-not-left-behind": {
    code: "MIGRATION_CHOICES_INCOMPLETE",
    message: "Only Knowledge Pods that need a re-index can be re-indexed or deleted here.",
  },
  "target-not-configured": {
    code: "NO_EMBEDDING_MODEL",
    message: "The new embedding model is not configured.",
  },
};

function refusalResponse(reason: MigrationRefusal): RouteResult {
  const response = REFUSAL_RESPONSES[reason] ?? {
    code: "MIGRATION_REFUSED",
    message: "The embedding-model change was refused.",
  };
  return conflictResult(response.code, response.message);
}

function startRefusal(
  deps: UiHandlerDeps,
  env: { readonly store: KnowledgeStore; readonly dbPath: string },
  choices: readonly EmbeddingMigrationPodRequest[],
): { readonly refusal: MigrationRefusal } | { readonly provider: ModelProviderConfig } {
  if (RUNS.has(env.dbPath) || STARTING.has(env.dbPath)) return { refusal: "already-running" };
  const status = embeddingMigrationStatus(deps, env.store, env.dbPath);
  if (status.target === undefined) return { refusal: "no-central-model" };
  // Without a model change, a run still repairs pods left behind by an earlier one: it re-indexes
  // them onto the active model, which is then also the target.
  const leftBehind = new Set(
    status.pods.filter((pod) => pod.reindexRequired === true).map((pod) => pod.capsuleId),
  );
  if (!status.needed && leftBehind.size === 0) return { refusal: "migration-not-needed" };
  // A repair touches only the pods left behind: every other pod is already on the active model and
  // must stay as it is, so a stale dialog can never re-embed or delete it.
  if (!status.needed && choices.some((c) => c.choice !== "leave" && !leftBehind.has(c.capsuleId))) {
    return { refusal: "pod-not-left-behind" };
  }
  const refusal = choicesRefusal(env.store, choices);
  if (refusal !== undefined) return { refusal };
  const provider = targetProvider(deps, status.target.modelId);
  return provider === undefined ? { refusal: "target-not-configured" } : { provider };
}

// What changed while the start verified the model: a cancel, or pods created or deleted since the
// person chose, which would leave a pod undecided and the cutover refused for good.
function lateRefusal(
  store: KnowledgeStore,
  choices: readonly EmbeddingMigrationPodRequest[],
  reservation: { readonly cancelled: boolean },
): MigrationRefusal | undefined {
  if (reservation.cancelled) return "cancelled-while-starting";
  return choicesRefusal(store, choices);
}

async function startMigration(
  deps: UiHandlerDeps,
  correlationId: string,
  choices: readonly EmbeddingMigrationPodRequest[],
): Promise<RouteResult> {
  const env = openStoreForDeps(deps);
  let reserved = false;
  try {
    const checked = startRefusal(deps, env, choices);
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
    const late = lateRefusal(env.store, choices, reservation);
    if (late !== undefined) return refuse(correlationId, late, refusalResponse(late));
    logStarted(correlationId, checked.provider.modelId, choices);
    applyChoices(env.store, verified.identity, choices);
    launchRun(deps, env.dbPath, correlationId);
    return { status: 202, body: embeddingMigrationStatus(deps, env.store, env.dbPath) };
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
    const choices = parseStartRequest(await readJsonObject(ctx.req, ctx.correlationId));
    return startMigration(deps, correlationIdOrUnknown(ctx.correlationId), choices);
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
      return { status: 200, body: embeddingMigrationStatus(deps, env.store, env.dbPath) };
    } finally {
      env.close();
    }
  });
}
