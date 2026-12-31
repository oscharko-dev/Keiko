import { recordAtlassianActionOutcome } from "./actionOutcomeActivity.js";
// Atlassian connector sync service (Issues #2242/#2243, Epic #2238, ADR-0128 D1/D5).
//
// keiko-server is the sole composition root for the sync lane: this service resolves the
// credential metadata, builds the gatewayFetch-backed bounded-body transport, runs the
// provider-agnostic fetch lane from keiko-connectors (Confluence #2242 and Jira #2243 plug into
// the SAME lane through `runProviderFetch`), and feeds the outcome into the keiko-local-knowledge
// connector-pod sink (shared parser/chunking/indexing pipeline).
//
// Jira incremental re-sync (#2243): when the persisted scope carries a provider watermark from a
// previous APPLIED run, the Jira source narrows its fetch set by `updated >= watermark - overlap`
// against the persisted fingerprint-baseline keys; the enumeration snapshot reports the carried
// (unchanged, not re-fetched) keys plus the run's new watermark, and both flow into the sink so
// carried items stay indexed, diff as unchanged, and the watermark only ever advances
// monotonically on applied runs. Scope is reconstructed from persisted approved state ONLY — the
// stored projectKeys/JQL are the run's scope by construction, so JQL drift on re-sync is
// impossible.
//
// Job model: explicit, user-triggered runs tracked in an in-process registry (the same
// poll-with-cancel convention the memory-consolidation jobs use). Job state is the #2240
// `AtlassianSyncJobState` contract — counts, closed reason codes, and the redacted change
// summary; no page/issue body, URL, JQL text, or upstream error text can enter it. Every run
// additionally produces exactly one content-free `AtlassianConnectorActivityRecord` (ADR-0128
// D6), retained in a bounded in-memory ring per BFF process.

import { randomUUID } from "node:crypto";
import {
  createConfluenceSyncSource,
  createJiraSyncSource,
  laterJiraProviderTimestamp,
  runAtlassianSyncFetch,
  type AtlassianCredentialMetadata,
  type AtlassianHttpBodyPort,
  type AtlassianSyncFetchOutcome,
  type AtlassianSyncItem,
  type JiraIncrementalSyncOptions,
  type JiraSyncEnumerationSnapshot,
} from "@oscharko-dev/keiko-connectors";
import type {
  AtlassianConnectorActionDisposition,
  AtlassianConnectorActivityOutcome,
  AtlassianConnectorActivityReasonCode,
  AtlassianConnectorActivityRecord,
  AtlassianConnectorProvider,
  AtlassianSyncChangeSummary,
  AtlassianSyncFailureReason,
  AtlassianSyncJobState,
  AtlassianSyncProgressCounts,
  KnowledgeCapsuleId,
  KnowledgeSourceId,
} from "@oscharko-dev/keiko-contracts";
import {
  ATLASSIAN_CONNECTOR_HUMAN_INITIATION_REASON,
  ATLASSIAN_CONNECTOR_SCHEMA_VERSION,
  DEFAULT_ATLASSIAN_SYNC_BOUNDS,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import {
  applyConnectorSyncRun,
  capsuleCanAnswer,
  createConnectorPodShell,
  createDefaultParserRegistry,
  getCapsule,
  readIndexedConnectorItemKeys,
  recordUnappliedConnectorSyncRun,
  requireConnectorSourceMetadata,
  withdrawConfirmedConnectorItems,
  type ConnectorSourceMetadata,
  type ConnectorSyncApplyResult,
  type ConnectorSyncContentItem,
  type ConnectorSyncEnumeration,
  type KnowledgeStore,
} from "@oscharko-dev/keiko-local-knowledge";
import { connectorIdForAuthRef } from "./connectorPodSource.js";
import type { UiHandlerDeps } from "../deps.js";
import { currentGatewayConfig } from "../redaction-secrets.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "../diagnostics-log.js";
import { openKnowledgeStoreForDeps } from "../local-knowledge-store-open.js";
import { processServerLogSink } from "../process-log-sink.js";
import {
  configuredEmbeddingProviders,
  localKnowledgeEmbeddingAdapterForProvider,
  resolveNewCapsuleEmbeddingIdentity,
  resolveProcessingModel,
  searchModelReader,
} from "../local-knowledge-handlers.js";

const ACTIVITY_RING_LIMIT = 200;

export { connectorIdForAuthRef };

// One deterministic source id per connector capsule (a connector pod has exactly one source).
export function connectorSourceIdFor(capsuleId: KnowledgeCapsuleId): KnowledgeSourceId {
  return `${String(capsuleId)}-source` as KnowledgeSourceId;
}

// ─── Typed request failures (expected 4xx; unexpected faults rethrow to the top-level catch) ──
export class AtlassianSyncRequestError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "AtlassianSyncRequestError";
    this.status = status;
    this.code = code;
  }
}

// ─── Governance rationale (Issue #2244, ADR-0128 D4) ──────────────────────────
// How this run was admitted, recorded on its terminal activity record. A direct human-triggered
// BFF start is human-approved by construction (ADR-0129 human-control invariant; ADR-0128 D5
// explicit user-triggered sync) and records `allowed` + `human-initiated`; an agent-initiated
// start under an Authority Envelope records the D4 disposition the policy seam derived
// (`allowed` when the mode admits it, `review-required` + the review reason when a human
// approved the pending action).
export interface AtlassianSyncGovernance {
  readonly disposition: AtlassianConnectorActionDisposition;
  readonly reasonCode?: AtlassianConnectorActivityReasonCode | undefined;
}

export const HUMAN_INITIATED_SYNC_GOVERNANCE: AtlassianSyncGovernance = Object.freeze({
  disposition: "allowed",
  reasonCode: ATLASSIAN_CONNECTOR_HUMAN_INITIATION_REASON,
});

// ─── Job registry ──────────────────────────────────────────────────────────────
interface MutableSyncJob {
  readonly jobId: string;
  readonly authRef: string;
  readonly connectorId: string;
  readonly provider: AtlassianConnectorProvider;
  readonly capsuleId: KnowledgeCapsuleId;
  readonly sourceId: KnowledgeSourceId;
  readonly controller: AbortController;
  readonly queuedAt: number;
  readonly governance: AtlassianSyncGovernance;
  startedAt?: number | undefined;
  state: AtlassianSyncJobState;
}

export class AtlassianSyncJobRegistry {
  private readonly jobs = new Map<string, MutableSyncJob>();
  private readonly activity: AtlassianConnectorActivityRecord[] = [];

  // Rejected input (validation, scope checks) must never reach `register`; this is the one
  // observable side-effect surface a wire-boundary test can assert stayed at zero.
  get jobCount(): number {
    return this.jobs.size;
  }

  register(job: MutableSyncJob): void {
    this.jobs.set(job.jobId, job);
  }

  get(jobId: string): MutableSyncJob | undefined {
    return this.jobs.get(jobId);
  }

  private activeRunForCapsule(capsuleId: string): MutableSyncJob | undefined {
    for (const job of this.jobs.values()) {
      if (String(job.capsuleId) !== capsuleId) continue;
      if (job.state.status === "pending" || job.state.status === "running") return job;
    }
    return undefined;
  }

  hasActiveRunForCapsule(capsuleId: string): boolean {
    return this.activeRunForCapsule(capsuleId) !== undefined;
  }

  activeJobIdForCapsule(capsuleId: string, authRef: string): string | undefined {
    const job = this.activeRunForCapsule(capsuleId);
    return job?.authRef === authRef ? job.jobId : undefined;
  }

  cancel(jobId: string): MutableSyncJob | undefined {
    const job = this.jobs.get(jobId);
    if (job === undefined) return undefined;
    job.controller.abort();
    return job;
  }

  recordActivity(record: AtlassianConnectorActivityRecord): void {
    this.activity.push(record);
    if (this.activity.length > ACTIVITY_RING_LIMIT) {
      this.activity.splice(0, this.activity.length - ACTIVITY_RING_LIMIT);
    }
  }

  listActivity(connectorId: string): readonly AtlassianConnectorActivityRecord[] {
    return this.activity.filter((record) => record.connectorId === connectorId);
  }

  reset(): void {
    for (const job of this.jobs.values()) job.controller.abort();
    this.jobs.clear();
    this.activity.length = 0;
  }
}

export const atlassianSyncJobRegistry = new AtlassianSyncJobRegistry();

// KEIKO-0565 remediation (PR #3289 review): see resolveAtlassianActionApprovalRegistry's doc
// comment in actionApprovals.ts — the same rule applies here. Every consumer resolves through this
// function; reading the bare `atlassianSyncJobRegistry` import directly is the bug that let two
// independently composed `UiHandlerDeps` graphs share one job/activity registry.
export function resolveAtlassianSyncJobRegistry(
  deps: Pick<UiHandlerDeps, "atlassianSyncJobRegistry">,
): AtlassianSyncJobRegistry {
  return deps.atlassianSyncJobRegistry ?? atlassianSyncJobRegistry;
}

// #2906 round 3 (PR #3289 review, follow-up to KEIKO-0565): startAtlassianSyncJob schedules
// executeSyncJob via a detached `setImmediate` that captures this run's `deps`/registry by
// closure. If the owning `UiHandlerDeps` graph is disposed (createUiHandlerDispose in deps.ts
// calls `registry.reset()`) before that callback runs -- or while it is still awaiting the
// provider fetch -- the job must not resurrect the cleared registry via `recordActivity`, nor
// reopen/mutate persistence on a graph that no longer owns it. `reset()` removes every job from
// the registry's map, so membership IS the disposal signal: a job cancelled through the ordinary
// `cancel()` route stays registered (only its controller aborts), so this guard never interferes
// with normal cancellation, only with a graph that has gone away out from under a running job.
export function syncJobStillOwned(
  deps: Pick<UiHandlerDeps, "atlassianSyncJobRegistry">,
  jobId: string,
): boolean {
  return resolveAtlassianSyncJobRegistry(deps).get(jobId) !== undefined;
}

// ─── Job state projection ──────────────────────────────────────────────────────
type JobCommonFields = Pick<
  AtlassianSyncJobState,
  "schemaVersion" | "jobId" | "connectorId" | "provider" | "queuedAt" | "progress"
>;

function jobCommon(job: MutableSyncJob, progress: AtlassianSyncProgressCounts): JobCommonFields {
  return {
    schemaVersion: ATLASSIAN_CONNECTOR_SCHEMA_VERSION,
    jobId: job.jobId,
    connectorId: job.connectorId,
    provider: job.provider,
    queuedAt: job.queuedAt,
    progress,
  };
}

function zeroProgress(): AtlassianSyncProgressCounts {
  return {
    enumeratedItems: 0,
    fetchedItems: 0,
    indexedItems: 0,
    skippedItems: 0,
    failedItems: 0,
  };
}

function terminalJobState(
  job: MutableSyncJob,
  progress: AtlassianSyncProgressCounts,
  summary: AtlassianSyncChangeSummary,
  failureReasons: readonly AtlassianSyncFailureReason[],
  now: number,
): AtlassianSyncJobState {
  const common = jobCommon(job, progress);
  const startedAt = job.startedAt;
  switch (summary.outcome) {
    case "succeeded":
      return {
        ...common,
        status: "succeeded",
        startedAt: startedAt ?? now,
        completedAt: now,
        changeSummary: summary,
      };
    case "partial":
      return {
        ...common,
        status: "partial",
        startedAt: startedAt ?? now,
        completedAt: now,
        changeSummary: summary,
        failureReasons,
      };
    case "cancelled":
      return {
        ...common,
        status: "cancelled",
        ...(startedAt !== undefined ? { startedAt } : {}),
        completedAt: now,
        changeSummary: summary,
      };
    case "failed":
      return {
        ...common,
        status: "failed",
        ...(startedAt !== undefined ? { startedAt } : {}),
        completedAt: now,
        failureReason: failureReasons[0] ?? "unavailable",
        changeSummary: summary,
      };
  }
}

// ─── Sync start ────────────────────────────────────────────────────────────────
export interface StartAtlassianSyncInput {
  readonly credential: AtlassianCredentialMetadata;
  // Initial Confluence sync: the explicit, user-selected space keys.
  readonly spaceKeys?: readonly string[] | undefined;
  // Initial Jira sync: the explicit, user-selected project keys plus optional opaque JQL
  // narrowing (#2240 JiraSyncScope; bounded, never logged, never in evidence).
  readonly projectKeys?: readonly string[] | undefined;
  readonly jql?: string | undefined;
  readonly displayName?: string | undefined;
  // Re-sync: the existing connector pod. Scope is reconstructed from persisted approved state
  // ONLY (never widened from the request).
  readonly capsuleId?: KnowledgeCapsuleId | undefined;
  // How this run was admitted (Issue #2244). Absent means a direct human-triggered BFF call,
  // which is human-approved by construction and records `allowed` + `human-initiated`.
  readonly governance?: AtlassianSyncGovernance | undefined;
  /** The request that started the run, when a request did. */
  readonly correlationId?: string | undefined;
  readonly now?: (() => number) | undefined;
}

export interface StartAtlassianSyncResult {
  readonly job: AtlassianSyncJobState;
  readonly capsuleId: KnowledgeCapsuleId;
}

interface PreparedSyncTarget {
  readonly capsuleId: KnowledgeCapsuleId;
  readonly sourceId: KnowledgeSourceId;
  readonly metadata: ConnectorSourceMetadata;
  // Jira incremental narrowing input (#2243): present only for a re-sync of a jira pod whose
  // previous applied run persisted a provider watermark. Read here, while the store is open,
  // because exactly one run per capsule can be active (registry guard below).
  readonly jiraIncremental?: JiraIncrementalSyncOptions | undefined;
}

function jiraIncrementalFor(
  store: KnowledgeStore,
  metadata: ConnectorSourceMetadata,
  capsuleId: KnowledgeCapsuleId,
  sourceId: KnowledgeSourceId,
): JiraIncrementalSyncOptions | undefined {
  if (metadata.provider !== "jira" || metadata.providerWatermark === undefined) return undefined;
  const capsule = getCapsule(store, capsuleId);
  if (capsule === undefined || !capsuleCanAnswer(store, capsule)) return undefined;
  return {
    providerWatermark: metadata.providerWatermark,
    knownItemKeys: readIndexedConnectorItemKeys(store, capsuleId, sourceId),
  };
}

function prepareResyncTarget(
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  credential: AtlassianCredentialMetadata,
): PreparedSyncTarget {
  const sourceId = connectorSourceIdFor(capsuleId);
  const metadata = requireConnectorSourceMetadata(store, capsuleId, sourceId);
  if (metadata.connectorId !== connectorIdForAuthRef(credential.authRef)) {
    throw new AtlassianSyncRequestError(
      409,
      "CONNECTOR_CREDENTIAL_MISMATCH",
      "The connector pod belongs to a different credential.",
    );
  }
  if (metadata.baseUrl !== credential.baseUrl) {
    throw new AtlassianSyncRequestError(
      409,
      "CONNECTOR_BASE_URL_CHANGED",
      "The credential's base URL no longer matches the pod's approved connector scope.",
    );
  }
  if (configuredEmbeddingProviders(currentGatewayConfig(deps)).length === 0) {
    throw new AtlassianSyncRequestError(
      409,
      "EMBEDDING_UNAVAILABLE",
      "No configured embedding-capable model is available for connector pods.",
    );
  }
  const jiraIncremental = jiraIncrementalFor(store, metadata, capsuleId, sourceId);
  return {
    capsuleId,
    sourceId,
    metadata,
    ...(jiraIncremental === undefined ? {} : { jiraIncremental }),
  };
}

// The approved scope for a NEW connector pod: provider decides which explicit user selection
// applies. Only jira carries the optional opaque JQL narrowing.
function initialScope(input: StartAtlassianSyncInput): {
  readonly scopeKeys: readonly string[];
  readonly jql?: string | undefined;
} {
  if (input.credential.provider === "jira") {
    return {
      scopeKeys: input.projectKeys ?? [],
      ...(input.jql === undefined ? {} : { jql: input.jql }),
    };
  }
  return { scopeKeys: input.spaceKeys ?? [] };
}

async function prepareInitialTarget(
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  input: StartAtlassianSyncInput,
): Promise<PreparedSyncTarget> {
  const identity = await resolveNewCapsuleEmbeddingIdentity(deps, store, input.correlationId);
  if (!identity.ok) {
    throw new AtlassianSyncRequestError(
      409,
      "EMBEDDING_UNAVAILABLE",
      "No configured embedding-capable model is available for connector pods.",
    );
  }
  const capsuleId = `connector-pod-${randomUUID()}` as KnowledgeCapsuleId;
  const sourceId = connectorSourceIdFor(capsuleId);
  const now = input.now;
  createConnectorPodShell(
    { store, capsuleId, sourceId, ...(now !== undefined ? { now } : {}) },
    {
      definition: {
        provider: input.credential.provider,
        connectorId: connectorIdForAuthRef(input.credential.authRef),
        baseUrl: input.credential.baseUrl,
        ...initialScope(input),
        bounds: DEFAULT_ATLASSIAN_SYNC_BOUNDS,
      },
      displayName: input.displayName ?? input.credential.displayName,
      embeddingModelIdentity: identity.identity,
    },
  );
  return {
    capsuleId,
    sourceId,
    metadata: requireConnectorSourceMetadata(store, capsuleId, sourceId),
  };
}

// ─── The provider seam (Confluence #2242; Jira #2243) ─────────────────────────
interface ProviderFetchInput {
  readonly metadata: ConnectorSourceMetadata;
  readonly http: AtlassianHttpBodyPort;
  readonly signal: AbortSignal;
  readonly now: () => number;
  readonly onProgress: (progress: AtlassianSyncProgressCounts) => void;
  readonly jiraIncremental?: JiraIncrementalSyncOptions | undefined;
  readonly onJiraEnumerated?: ((snapshot: JiraSyncEnumerationSnapshot) => void) | undefined;
}

function runProviderFetch(input: ProviderFetchInput): Promise<AtlassianSyncFetchOutcome> {
  if (input.metadata.provider === "confluence") {
    return runAtlassianSyncFetch({
      source: createConfluenceSyncSource({
        baseUrl: input.metadata.baseUrl,
        connectorId: input.metadata.connectorId,
        spaceKeys: input.metadata.scopeKeys,
      }),
      http: input.http,
      bounds: input.metadata.bounds,
      signal: input.signal,
      now: input.now,
      onProgress: input.onProgress,
    });
  }
  // Scope preservation by construction: projectKeys and the opaque JQL come exclusively from the
  // persisted approved metadata — a re-sync request cannot supply, widen, or swap them.
  return runAtlassianSyncFetch({
    source: createJiraSyncSource({
      baseUrl: input.metadata.baseUrl,
      connectorId: input.metadata.connectorId,
      projectKeys: input.metadata.scopeKeys,
      ...(input.metadata.jql === undefined ? {} : { jql: input.metadata.jql }),
      ...(input.jiraIncremental === undefined ? {} : { incremental: input.jiraIncremental }),
      ...(input.onJiraEnumerated === undefined ? {} : { onEnumerated: input.onJiraEnumerated }),
    }),
    http: input.http,
    bounds: input.metadata.bounds,
    signal: input.signal,
    now: input.now,
    onProgress: input.onProgress,
  });
}

// ─── Run execution ─────────────────────────────────────────────────────────────
interface SyncRunContext {
  readonly deps: UiHandlerDeps;
  readonly job: MutableSyncJob;
  readonly httpBodyPort: AtlassianHttpBodyPort;
  readonly metadata: ConnectorSourceMetadata;
  readonly now: () => number;
  readonly jiraIncremental?: JiraIncrementalSyncOptions | undefined;
  // Holder for the Jira enumeration snapshot (carried keys + watermark); written by the adapter's
  // onEnumerated callback during the run and consumed at finalize time.
  readonly enumeration: { snapshot?: JiraSyncEnumerationSnapshot | undefined };
}

function updateRunningProgress(
  context: SyncRunContext,
  progress: AtlassianSyncProgressCounts,
): void {
  context.job.state = {
    ...jobCommon(context.job, progress),
    status: "running",
    startedAt: context.job.startedAt ?? context.now(),
  };
}

function itemsForSink(items: readonly AtlassianSyncItem[]): readonly ConnectorSyncContentItem[] {
  const encoder = new TextEncoder();
  return items.map((item) => ({
    itemKey: item.itemKey,
    relativePath: item.relativePath,
    title: item.title,
    bytes: encoder.encode(item.contentHtml),
    ...(item.webuiPath === undefined ? {} : { webuiPath: item.webuiPath }),
    ...(item.citationMetadataJson === undefined
      ? {}
      : { citationMetadataJson: item.citationMetadataJson }),
  }));
}

type CompletedFetchOutcome = Extract<AtlassianSyncFetchOutcome, { status: "completed" }>;

function completedEnumeration(
  outcome: CompletedFetchOutcome,
  carriedItemKeys: readonly string[] = [],
): ConnectorSyncEnumeration {
  const denied: string[] = [];
  const failed: string[] = [];
  for (const failure of outcome.failures) {
    (failure.reason === "permission-denied" ? denied : failed).push(failure.itemKey);
  }
  return {
    enumeratedItemKeys: outcome.enumeratedItemKeys,
    carriedItemKeys,
    deniedItemKeys: denied,
    failedItemKeys: failed,
  };
}

function failureReasonsOf(outcome: CompletedFetchOutcome): readonly AtlassianSyncFailureReason[] {
  return [...new Set(outcome.failures.map((failure) => failure.reason))];
}

interface FinalizedRun {
  readonly apply: ConnectorSyncApplyResult;
  readonly reason: AtlassianSyncFailureReason | undefined;
}

// A run that fetched everything can still fail to index it, and then needs a reason too.
function appliedRunReason(
  outcome: CompletedFetchOutcome,
  { outcome: applied }: AtlassianSyncChangeSummary,
): AtlassianSyncFailureReason | undefined {
  const unindexed = applied === "partial" || applied === "failed" ? "indexing-failed" : undefined;
  return failureReasonsOf(outcome)[0] ?? unindexed;
}

function reportSyncFailure(context: SyncRunContext, error: unknown): void {
  emitServerDiagnostic(
    context.deps.diagnostics,
    serverDiagnosticFromError({
      correlationId: context.job.jobId,
      operation: "atlassian.sync-job",
      source: "atlassian.sync-service",
      error,
      redact: () => "server-operation-failed",
      now: context.now,
    }),
  );
}

// Atlassian delivered, but no configured model can index the pod: the run says which of the two it is.
async function recordUnindexable(
  context: SyncRunContext,
  store: KnowledgeStore,
  model: Extract<Awaited<ReturnType<typeof resolveProcessingModel>>, { readonly ok: false }>,
  enumeration: ConnectorSyncEnumeration,
): Promise<FinalizedRun> {
  const { job } = context;
  const signal = job.controller.signal;
  await withdrawConfirmedConnectorItems(
    {
      store,
      capsuleId: job.capsuleId,
      sourceId: job.sourceId,
      logSink: processServerLogSink(),
    },
    job.jobId,
    enumeration,
    signal,
  );
  if (signal.aborted)
    return recordUnappliedRun(context, store, { outcome: "cancelled", reason: undefined });
  if (model.reason === "search-model-change-open") {
    return recordUnappliedRun(context, store, {
      outcome: "partial",
      reason: "search-model-change-open",
    });
  }
  reportSyncFailure(
    context,
    new AtlassianSyncRequestError(409, "EMBEDDING_UNAVAILABLE", model.message),
  );
  return recordUnappliedRun(context, store, { outcome: "failed", reason: "indexing-failed" });
}

async function applyCompletedOutcome(
  context: SyncRunContext,
  store: KnowledgeStore,
  outcome: CompletedFetchOutcome,
): Promise<FinalizedRun> {
  const capsule = getCapsule(store, context.job.capsuleId);
  if (capsule === undefined) {
    throw new AtlassianSyncRequestError(
      404,
      "POD_NOT_FOUND",
      "The connector pod no longer exists.",
    );
  }
  // A pod left on an older search model is moved by the sync, as a folder pod is by processing it
  // (#4885): indexing on with its own model would leave it at "needs processing".
  const model = await resolveProcessingModel(
    context.deps,
    store,
    capsule,
    "refreshing",
    context.job.jobId,
  );
  const { job } = context;
  const signal = job.controller.signal;
  if (signal.aborted)
    return recordUnappliedRun(context, store, { outcome: "cancelled", reason: undefined });
  // Jira (#2243): carried keys re-join the enumerated view inside the sink; the watermark only
  // advances monotonically (never regresses on a re-sync that saw no newer update) and only on
  // applied runs.
  const snapshot = context.enumeration.snapshot;
  const enumeration = completedEnumeration(outcome, snapshot?.carriedItemKeys);
  if (!model.ok) return recordUnindexable(context, store, model, enumeration);
  const { provider, replacement } = model.resolved;
  const providerWatermark =
    context.metadata.provider === "jira"
      ? laterJiraProviderTimestamp(context.metadata.providerWatermark, snapshot?.providerWatermark)
      : undefined;
  const apply = await applyConnectorSyncRun(
    {
      store,
      capsuleId: context.job.capsuleId,
      sourceId: context.job.sourceId,
      parserRegistry: createDefaultParserRegistry(),
      embeddingAdapter: localKnowledgeEmbeddingAdapterForProvider(context.deps, provider),
      searchModel: searchModelReader(() => currentGatewayConfig(context.deps), store),
      // The stored text of an unchanged item is all the new vectors need.
      ...(replacement === undefined
        ? {}
        : { replacementIdentity: { ...replacement, reembedOnly: true } }),
      signal: context.job.controller.signal,
      // Connector pods index through the same orchestrator as folder pods; without this sink a
      // connector sync is silent even though the folder lane writes a full spine.
      logSink: processServerLogSink(),
      now: context.now,
    },
    {
      runId: context.job.jobId,
      items: itemsForSink(outcome.items),
      ...enumeration,
      ...(providerWatermark === undefined ? {} : { providerWatermark }),
    },
  );
  return { apply, reason: appliedRunReason(outcome, apply.changeSummary) };
}

interface UnappliedRunMapping {
  readonly outcome: "cancelled" | "partial" | "failed";
  readonly reason: AtlassianSyncFailureReason | undefined;
}

// A non-completed fetch outcome maps onto the applied-run vocabulary: a cancelled run stays
// cancelled (no reason), a truncated run becomes a partial apply, and a failed run stays failed —
// the latter two carry the fetch failure reason.
function mapUnappliedRun(
  outcome: Exclude<AtlassianSyncFetchOutcome, { status: "completed" }>,
): UnappliedRunMapping {
  if (outcome.status === "cancelled") return { outcome: "cancelled", reason: undefined };
  if (outcome.status === "truncated") return { outcome: "partial", reason: outcome.reason };
  return { outcome: "failed", reason: outcome.reason };
}

function recordUnappliedOutcome(
  context: SyncRunContext,
  store: KnowledgeStore,
  outcome: Exclude<AtlassianSyncFetchOutcome, { status: "completed" }>,
): FinalizedRun {
  return recordUnappliedRun(context, store, mapUnappliedRun(outcome));
}

function recordUnappliedRun(
  context: SyncRunContext,
  store: KnowledgeStore,
  mapping: UnappliedRunMapping,
): FinalizedRun {
  const apply = recordUnappliedConnectorSyncRun(
    {
      store,
      capsuleId: context.job.capsuleId,
      sourceId: context.job.sourceId,
      now: context.now,
    },
    {
      runId: context.job.jobId,
      outcome: mapping.outcome,
      ...(mapping.reason === undefined ? {} : { failureReason: mapping.reason }),
    },
  );
  return { apply, reason: mapping.reason };
}

const ACTIVITY_OUTCOME_BY_SUMMARY: Readonly<
  Record<AtlassianSyncChangeSummary["outcome"], AtlassianConnectorActivityOutcome>
> = {
  succeeded: "succeeded",
  partial: "succeeded",
  failed: "failed",
  cancelled: "cancelled",
};

// The D4 action-type row for a sync run, by provider (`sync-space` is Confluence-only vocabulary;
// Jira runs are `sync-project`).
const SYNC_ACTION_TYPE_BY_PROVIDER: Readonly<
  Record<AtlassianConnectorProvider, "sync-space" | "sync-project">
> = {
  confluence: "sync-space",
  jira: "sync-project",
};

// The record's one reason code (exactly-one-reason rule): a failed run always carries its
// closed failure reason; otherwise the governance rationale (`human-initiated` for direct BFF
// starts, the review reason for approved agent starts) wins over an incidental partial-failure
// reason, which remains fully visible in the change summary and the job state.
function syncActivityReasonCode(
  context: SyncRunContext,
  outcome: AtlassianConnectorActivityOutcome,
  failureReason: AtlassianSyncFailureReason | undefined,
): AtlassianConnectorActivityReasonCode | undefined {
  if (outcome === "failed") return failureReason;
  return context.job.governance.reasonCode ?? failureReason;
}

// Exactly one content-free activity record per run attempt (ADR-0128 D6): identifiers, closed
// reason codes, the redacted change summary, and durations only. The disposition is the
// governance rationale resolved at start time (Issue #2244): `allowed` + `human-initiated` for
// a direct human-triggered start, or the envelope-derived D4 disposition for an agent start.
function recordSyncActivity(
  context: SyncRunContext,
  summary: AtlassianSyncChangeSummary,
  reasonCode: AtlassianSyncFailureReason | undefined,
  completedAt: number,
): void {
  const outcome = ACTIVITY_OUTCOME_BY_SUMMARY[summary.outcome];
  const recordedReason = syncActivityReasonCode(context, outcome, reasonCode);
  // KEIKO-0565: resolve context.deps's OWN registry, not the process-wide singleton (PR #3289
  // review) — context.deps is the same UiHandlerDeps the run started under (see startAtlassianSyncJob).
  const record: AtlassianConnectorActivityRecord = {
    schemaVersion: ATLASSIAN_CONNECTOR_SCHEMA_VERSION,
    activityId: randomUUID(),
    occurredAt: completedAt,
    connectorId: context.job.connectorId,
    provider: context.job.provider,
    actionType: SYNC_ACTION_TYPE_BY_PROVIDER[context.job.provider],
    actionClass: "connector-access",
    disposition: context.job.governance.disposition,
    outcome,
    ...(recordedReason === undefined ? {} : { reasonCode: recordedReason }),
    correlationId: context.job.jobId,
    durationMs: Math.max(0, completedAt - (context.job.startedAt ?? context.job.queuedAt)),
    syncSummary: summary,
  };
  resolveAtlassianSyncJobRegistry(context.deps).recordActivity(record);
  // The global projection reports the actual execution failure; the UI ring retains its governance reason.
  recordAtlassianActionOutcome(
    context.deps.atlassianConnectorCredentials ?? {},
    reasonCode === undefined ? record : { ...record, reasonCode },
    context.deps.autonomousDeliveryDeploymentCeiling ?? "governed-assist",
  );
}

function progressWithIndexing(
  progress: AtlassianSyncProgressCounts,
  apply: ConnectorSyncApplyResult,
): AtlassianSyncProgressCounts {
  return { ...progress, indexedItems: apply.indexing?.processedDocuments ?? 0 };
}

async function finalizeRun(
  context: SyncRunContext,
  outcome: AtlassianSyncFetchOutcome,
): Promise<void> {
  const opened = openKnowledgeStoreForDeps(context.deps, { recover: true });
  try {
    const result =
      outcome.status === "completed"
        ? await applyCompletedOutcome(context, opened.store, outcome)
        : recordUnappliedOutcome(context, opened.store, outcome);
    const completedAt = context.now();
    const fetched = outcome.status === "completed" ? failureReasonsOf(outcome) : [];
    const runReason = result.reason === undefined ? [] : [result.reason];
    const failureReasons =
      result.reason === "search-model-change-open" || fetched.length === 0 ? runReason : fetched;
    context.job.state = terminalJobState(
      context.job,
      progressWithIndexing(outcome.progress, result.apply),
      result.apply.changeSummary,
      failureReasons,
      completedAt,
    );
    recordSyncActivity(context, result.apply.changeSummary, result.reason, completedAt);
  } finally {
    opened.close();
  }
}

// Failures of the run machinery itself (store faults, adapter bugs) must never vanish: the job
// terminates as failed/unavailable with a synthetic zero-count summary and one activity record —
// the job registry is the operator-facing diagnostic surface for background sync runs.
function failJobClosed(context: SyncRunContext): void {
  const completedAt = context.now();
  const summary: AtlassianSyncChangeSummary = {
    schemaVersion: ATLASSIAN_CONNECTOR_SCHEMA_VERSION,
    outcome: "failed",
    counts: {
      addedItems: 0,
      changedItems: 0,
      removedItems: 0,
      unchangedItems: 0,
      failedItems: 0,
      deniedItems: 0,
    },
    fingerprintSetDigest: "0".repeat(64),
    completedAt,
  };
  context.job.state = terminalJobState(
    context.job,
    context.job.state.progress,
    summary,
    ["unavailable"],
    completedAt,
  );
  recordSyncActivity(context, summary, "unavailable", completedAt);
}

async function executeSyncJob(context: SyncRunContext): Promise<void> {
  // The graph may already be disposed before this detached setImmediate callback ever runs.
  if (!syncJobStillOwned(context.deps, context.job.jobId)) return;
  try {
    context.job.startedAt = context.now();
    updateRunningProgress(context, zeroProgress());
    const outcome = await runProviderFetch({
      metadata: context.metadata,
      http: context.httpBodyPort,
      signal: context.job.controller.signal,
      now: context.now,
      onProgress: (progress) => {
        updateRunningProgress(context, progress);
      },
      ...(context.jiraIncremental === undefined
        ? {}
        : { jiraIncremental: context.jiraIncremental }),
      onJiraEnumerated: (snapshot) => {
        context.enumeration.snapshot = snapshot;
      },
    });
    // ...or disposal can race the in-flight fetch itself (abort does not guarantee the provider
    // settles synchronously). Re-check before finalize reopens/mutates persistence.
    if (!syncJobStillOwned(context.deps, context.job.jobId)) return;
    await finalizeRun(context, outcome);
  } catch (error) {
    if (!syncJobStillOwned(context.deps, context.job.jobId)) return;
    reportSyncFailure(context, error);
    failJobClosed(context);
  }
}

function buildPendingJob(
  input: StartAtlassianSyncInput,
  target: PreparedSyncTarget,
  queuedAt: number,
): MutableSyncJob {
  const jobId = randomUUID();
  const pendingState: AtlassianSyncJobState = {
    schemaVersion: ATLASSIAN_CONNECTOR_SCHEMA_VERSION,
    jobId,
    connectorId: target.metadata.connectorId,
    provider: target.metadata.provider,
    queuedAt,
    progress: zeroProgress(),
    status: "pending",
  };
  return {
    jobId,
    authRef: input.credential.authRef,
    connectorId: target.metadata.connectorId,
    provider: target.metadata.provider,
    capsuleId: target.capsuleId,
    sourceId: target.sourceId,
    controller: new AbortController(),
    queuedAt,
    // A start without explicit governance is a direct human-triggered BFF call (Issue #2244).
    governance: input.governance ?? HUMAN_INITIATED_SYNC_GOVERNANCE,
    state: pendingState,
  };
}

// Start one explicit sync run (initial when scope keys are provided, re-sync when `capsuleId`
// is). Returns the pending job snapshot; execution continues in the background and is observed
// via the status/cancel routes.
export async function startAtlassianSyncJob(
  deps: UiHandlerDeps,
  input: StartAtlassianSyncInput,
  httpBodyPort: AtlassianHttpBodyPort,
): Promise<StartAtlassianSyncResult> {
  const now = input.now ?? ((): number => Date.now());
  const opened = openKnowledgeStoreForDeps(deps, { recover: true });
  let target: PreparedSyncTarget;
  try {
    target =
      input.capsuleId !== undefined
        ? prepareResyncTarget(deps, opened.store, input.capsuleId, input.credential)
        : await prepareInitialTarget(deps, opened.store, input);
  } finally {
    opened.close();
  }
  // KEIKO-0565: resolve THIS call's own deps-scoped registry once and reuse it for both the
  // capacity check and the registration below, so they observe the same instance (PR #3289 review).
  const syncJobRegistry = resolveAtlassianSyncJobRegistry(deps);
  if (syncJobRegistry.hasActiveRunForCapsule(String(target.capsuleId))) {
    throw new AtlassianSyncRequestError(
      409,
      "SYNC_ALREADY_RUNNING",
      "A sync run is already active for this connector pod.",
    );
  }
  const job = buildPendingJob(input, target, now());
  syncJobRegistry.register(job);
  const context: SyncRunContext = {
    deps,
    job,
    httpBodyPort,
    metadata: target.metadata,
    now,
    ...(target.jiraIncremental === undefined ? {} : { jiraIncremental: target.jiraIncremental }),
    enumeration: {},
  };
  setImmediate(() => {
    void executeSyncJob(context);
  });
  return { job: job.state, capsuleId: target.capsuleId };
}
