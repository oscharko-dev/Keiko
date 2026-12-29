// Explicit refresh for an approved HTML Manual Knowledge Pod (Epic #1856, Issue #1891).
//
// Re-runs the EXACT bounded crawl a pod was created from, then re-indexes the reachable pages over
// the existing capsule/source using the incremental indexing lifecycle (unchanged pages skip,
// changed pages re-embed, removed pages prune). It reuses the create-time machinery end to end —
// `crawlManual`, `runIndexingJob`, `buildKnowledgePodSummary` — and adds no second crawl or
// retrieval path.
//
// Governance invariants (Epic #1856):
//   • Scope preservation: the crawl scope + limits are reconstructed ONLY from persisted approved
//     state (`html_manual_sources`); the caller cannot supply or widen a scope. The scope guard in
//     `crawlManual` still fails closed on every escape vector.
//   • Fail closed on limits: a crawl that reaches its page/byte/depth/time limit is NOT applied
//     (a truncated crawl is not an authoritative view of the manual); the previous pod is left fully
//     usable and the operator is told to narrow scope or raise the limit.
//   • A cancelled or empty crawl never overwrites the previous usable pod state.

import { randomUUID } from "node:crypto";

import type {
  HtmlManualCrawlScope,
  HtmlManualSource,
  KnowledgeCapsuleId,
  KnowledgePodSummary,
  KnowledgeSourceId,
  ManualRefreshChangeSummary,
} from "@oscharko-dev/keiko-contracts";
import {
  DEFAULT_DOCUMENTATION_MANUAL_SCOPE_LIMITS,
  HTML_MANUAL_SOURCE_SCHEMA_VERSION,
  htmlManualReachableFilesScope,
  validateHtmlManualSource,
} from "@oscharko-dev/keiko-contracts/runtime/html-manual-source";
import type { OpenAIEmbeddingAdapter } from "@oscharko-dev/keiko-model-gateway";

import { getCapsule, writeCapsuleState } from "./capsule-lifecycle.js";
import { inTransaction } from "./embedding-migration-record.js";
import { PUBLISHED_INDEX_EXISTS_SQL } from "./capsule-answerability.js";
import {
  crawlManual,
  createManualPageWorkspaceFs,
  type ManualCrawlEvent,
  type ManualCrawlFetcher,
  type ManualCrawlResult,
} from "./crawl/index.js";
import { KnowledgeStoreError } from "./errors.js";
import { deleteDocumentRow, readExistingDocumentRow } from "./discovery/persist.js";
import { documentIdFor } from "./discovery/types.js";
import { inPodRefreshTurn, whenNoRunWritesPod } from "./indexing/pod-refresh-turn.js";
import type { SearchModelReader } from "./indexing/active-runs.js";
import { runIndexingJob, type IndexingEvent, type IndexingResult } from "./indexing/index.js";
import { givenRunPorts } from "./indexing/run-ports.js";
import { buildKnowledgePodSummary } from "./knowledge-pods.js";
import {
  readManualPageFingerprints,
  type ManualPageFingerprint,
} from "./manual-page-fingerprints.js";
import { pagesToFingerprints, publishIndexedManualPages } from "./manual-pod.js";
import { drainIndexingRun, type DrainedIndexing } from "./indexing/drain-indexing.js";
import { computeManualRefreshChangeSummary } from "./manual-refresh-change-summary.js";
import {
  buildHtmlManualIndexingProgress,
  type HtmlManualIndexingProgress,
} from "./manual-pod-progress.js";
import {
  HTML_MANUAL_SOURCE_SCOPE_VERSION,
  readHtmlManualSourceMetadata,
  updateHtmlManualRefreshState,
  type HtmlManualSourceMetadata,
} from "./manual-source-metadata.js";
import type { AuditEventSink } from "./privacy/index.js";
import type { ParserRegistry } from "./parsers/index.js";
import { listCapsuleSources, updateSourceScopeInCapsule } from "./source-lifecycle.js";
import type { KnowledgeStore } from "./store.js";
import type { KnowledgeLogSink } from "./knowledge-log.js";

export interface RefreshHtmlManualPodDeps {
  readonly store: KnowledgeStore;
  readonly parserRegistry: ParserRegistry;
  readonly embeddingAdapter: OpenAIEmbeddingAdapter;
  // Injected byte-retrieval port (WorkspaceFs-backed for local manuals). A gatewayFetch-backed
  // keiko-server fetcher for intranet manuals is NOT implemented yet, and this function has no
  // live server route or UI trigger — see Issue #2063. The refresh never constructs a fetcher
  // itself (trust-9).
  readonly fetcher: ManualCrawlFetcher;
  readonly capsuleId: KnowledgeCapsuleId;
  readonly sourceId: KnowledgeSourceId;
  /** The caller's id of this refresh, so that a wait for its turn can be read with its job. */
  readonly correlationId?: string | undefined;
  /** Which model questions are asked with while the pod is written. */
  readonly searchModel?: SearchModelReader | undefined;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly idSource?: () => string;
  readonly auditSink?: AuditEventSink;
  readonly logSink?: KnowledgeLogSink | undefined;
  readonly onCrawlEvent?: (event: ManualCrawlEvent) => void;
  readonly onIndexEvent?: (event: IndexingEvent) => void;
}

export interface RefreshHtmlManualPodResult {
  readonly capsuleId: KnowledgeCapsuleId;
  readonly sourceId: KnowledgeSourceId;
  readonly crawl: ManualCrawlResult;
  // Absent when the refresh failed closed before applying (limit-reached, empty, or cancelled crawl).
  readonly indexing?: IndexingResult;
  readonly summary: KnowledgePodSummary;
  readonly progress: HtmlManualIndexingProgress;
  // Redacted change summary (#1892): counts + reason codes + opaque crawl-run fingerprint only.
  readonly changeSummary: ManualRefreshChangeSummary;
  // Whether the refresh ran its index-apply path (a completed, non-empty crawl). False when it failed
  // closed before applying (limit-reached / empty / cancelled crawl), leaving the prior pod intact —
  // the ground-truth signal a caller needs to report a non-applied refresh as failed, not succeeded.
  readonly applied: boolean;
}

// Rebuild the approved crawl scope from persisted metadata ONLY — never from caller input, so a
// refresh cannot widen the approved origin/root/path-prefix.
function reconstructScope(metadata: HtmlManualSourceMetadata): HtmlManualCrawlScope | undefined {
  if (metadata.sourceKind === "html-manual-local") {
    if (metadata.rootPath === undefined) return undefined;
    return {
      kind: "html-manual-local",
      rootPath: metadata.rootPath,
      ...(metadata.entryPath !== undefined ? { entryPath: metadata.entryPath } : {}),
    };
  }
  if (metadata.origin === undefined) return undefined;
  return {
    kind: "html-manual-http",
    origin: metadata.origin,
    pathPrefix: metadata.pathPrefix ?? null,
  };
}

// Reconstruct and re-validate the approved source. The persisted limits pin the exact bounded crawl;
// a legacy row written before limits were persisted falls back to the governed defaults (which are
// the maximum allowed bound, so this never widens beyond policy).
function reconstructHtmlManualSource(
  metadata: HtmlManualSourceMetadata,
  proposedPodName: string,
): HtmlManualSource {
  if (
    metadata.sourceScopeVersion !== undefined &&
    metadata.sourceScopeVersion !== HTML_MANUAL_SOURCE_SCOPE_VERSION
  ) {
    throw new KnowledgeStoreError("persisted manual source scope version is unsupported");
  }
  const scope = reconstructScope(metadata);
  if (scope === undefined) {
    throw new KnowledgeStoreError("persisted manual scope is incomplete; cannot refresh");
  }
  const result = validateHtmlManualSource({
    schemaVersion: HTML_MANUAL_SOURCE_SCHEMA_VERSION,
    scope,
    limits: metadata.limits ?? DEFAULT_DOCUMENTATION_MANUAL_SCOPE_LIMITS,
    sourceFingerprint: metadata.sourceFingerprint,
    proposedPodName,
  });
  if (!result.ok) {
    throw new KnowledgeStoreError(
      `persisted manual source is invalid; cannot refresh: ${result.errors.join("; ")}`,
    );
  }
  return result.value;
}

function runRefreshIndexing(
  deps: RefreshHtmlManualPodDeps,
  rootPath: string,
  crawl: ManualCrawlResult,
  prior: ReadonlyMap<string, ManualPageFingerprint>,
  crawlRunId: string,
): Promise<AppliedRefresh> {
  const workspaceFs = createManualPageWorkspaceFs(rootPath, crawl.pages);
  const events = runIndexingJob({
    capsuleId: deps.capsuleId,
    sourceIds: [deps.sourceId],
    parserRegistry: deps.parserRegistry,
    workspaceFs,
    retainUndiscoveredOnFailure: true,
    ...(crawl.removalCoverageIncomplete ? { retainUndiscoveredDocuments: true } : {}),
    embeddingAdapter: deps.embeddingAdapter,
    store: deps.store,
    searchModel: deps.searchModel,
    ...givenRunPorts(deps),
  });
  return drainIndexingRun(events, deps.onIndexEvent, (indexed) => {
    if (indexed.result?.status === "succeeded") {
      deleteManualPages(deps, crawl.withdrawnPages ?? []);
    }
    // A mixed run can commit individual pages while retaining every undiscovered document.
    // Keep those pages in the baseline so a clean retry can still detect their removal.
    const found = pagesToFingerprints(crawl);
    const newPages =
      crawl.removalCoverageIncomplete || (indexed.result?.failedDocuments ?? 0) > 0
        ? retainUnverifiedPages(found, prior, crawl)
        : found;
    publishIndexedManualPages(deps, newPages, indexed, crawlRunId);
    return { ...indexed, newPages };
  });
}

function deleteManualPages(
  deps: RefreshHtmlManualPodDeps,
  paths: readonly string[],
): readonly string[] {
  const { store, capsuleId, sourceId } = deps;
  const { db } = store._internal;
  const removed: string[] = [];
  for (const relativePath of paths) {
    const id = documentIdFor({ capsuleId, sourceId, relativePath });
    if (readExistingDocumentRow(db, capsuleId, id) === undefined) continue;
    deleteDocumentRow(db, capsuleId, id);
    removed.push(relativePath);
  }
  return removed;
}

async function withdrawConfirmedPages(
  deps: RefreshHtmlManualPodDeps,
  rootPath: string,
  crawl: ManualCrawlResult,
  crawlRunId: string,
): Promise<readonly string[]> {
  const paths = crawl.confirmedWithdrawals;
  if (paths === undefined || crawl.status === "cancelled") return [];
  return whenNoRunWritesPod({ ...deps, runId: crawlRunId }, deps.signal, () => {
    if (deps.signal?.aborted) return [];
    if (resolveRefreshSource(deps).rootPath !== rootPath)
      throw new KnowledgeStoreError("manual source changed while its pages were fetched");
    const { store, capsuleId, sourceId } = deps;
    const { db, now } = store._internal;
    return inTransaction(db, () => {
      const removed = deleteManualPages(deps, paths);
      db.prepare(
        "DELETE FROM html_manual_page_fingerprints WHERE capsule_id = :c AND source_id = :s " +
          "AND relative_path IN (SELECT value FROM json_each(:paths))",
      ).run({ c: capsuleId, s: sourceId, paths: JSON.stringify(paths) });
      if (
        removed.length > 0 &&
        getCapsule(store, capsuleId)?.lifecycleState === "ready" &&
        db.prepare(PUBLISHED_INDEX_EXISTS_SQL).get({ capsule_id: capsuleId }) === undefined
      ) {
        writeCapsuleState(db, capsuleId, "stale", now());
      }
      return removed;
    });
  });
}

interface ResolvedSource {
  readonly source: HtmlManualSource;
  readonly rootPath: string;
}

// Load + validate everything a refresh needs from persisted state, failing closed if the pod is not
// a crawled HTML manual or its approved scope is incomplete.
function resolveRefreshSource(deps: RefreshHtmlManualPodDeps): ResolvedSource {
  const metadata = readHtmlManualSourceMetadata(deps.store, deps.capsuleId, deps.sourceId);
  if (metadata === undefined) {
    throw new KnowledgeStoreError("no approved HTML manual source to refresh");
  }
  const attached = listCapsuleSources(deps.store, deps.capsuleId).find(
    (candidate) => candidate.id === deps.sourceId,
  );
  if (attached?.scope.kind !== "files") {
    throw new KnowledgeStoreError("manual source is not a crawled HTML manual; cannot refresh");
  }
  return {
    source: reconstructHtmlManualSource(metadata, attached.displayName),
    rootPath: attached.scope.rootPath,
  };
}

interface AppliedRefresh extends DrainedIndexing {
  readonly newPages: readonly ManualPageFingerprint[];
}

// Apply a completed crawl to the pod: update the source scope to the new page set (which prunes
// removed pages and includes added ones), re-index incrementally, and — only on a clean success —
// advance the persisted per-page fingerprint baseline. A failed or cancelled index keeps the prior
// baseline so a retry re-diffs against the last good state.
async function applyRefresh(
  deps: RefreshHtmlManualPodDeps,
  rootPath: string,
  crawl: ManualCrawlResult,
  crawlRunId: string,
  prior: ReadonlyMap<string, ManualPageFingerprint>,
): Promise<AppliedRefresh> {
  const newScope = htmlManualReachableFilesScope(
    rootPath,
    crawl.pages.map((page) => page.relativePath),
  );
  if (newScope === null) {
    throw new KnowledgeStoreError("refreshed manual produced an unsafe indexing scope");
  }
  updateSourceScopeInCapsule(deps.store, deps.capsuleId, deps.sourceId, newScope);
  return runRefreshIndexing(deps, rootPath, crawl, prior, crawlRunId);
}

function retainUnverifiedPages(
  found: readonly ManualPageFingerprint[],
  prior: ReadonlyMap<string, ManualPageFingerprint>,
  crawl: ManualCrawlResult,
): readonly ManualPageFingerprint[] {
  const accountedFor = new Set([
    ...found.map((page) => page.relativePath),
    ...(crawl.withdrawnPages ?? []),
    ...(crawl.confirmedWithdrawals ?? []),
  ]);
  return [...found, ...[...prior.values()].filter((page) => !accountedFor.has(page.relativePath))];
}

// A crawl that completed within budget and produced pages is the only case a refresh applies. A
// limit-reached crawl fails closed (truncated, non-authoritative); empty/cancelled leave prior state.
function shouldApply(crawl: ManualCrawlResult): boolean {
  return crawl.status === "completed" && crawl.pages.length > 0;
}

export async function refreshHtmlManualPod(
  deps: RefreshHtmlManualPodDeps,
): Promise<RefreshHtmlManualPodResult> {
  // The crawl runs before the index job exists, so the turn covers the crawl as well.
  return inPodRefreshTurn({ ...deps, runId: deps.correlationId }, () =>
    refreshHtmlManualPodInTurn(deps),
  );
}

function crawlRefreshSource(
  deps: RefreshHtmlManualPodDeps,
  source: HtmlManualSource,
): Promise<ManualCrawlResult> {
  const { fetcher, signal, now, onCrawlEvent } = deps;
  return crawlManual(
    {
      fetcher,
      ...(signal === undefined ? {} : { signal }),
      ...(now === undefined ? {} : { now }),
      ...(onCrawlEvent === undefined ? {} : { onEvent: onCrawlEvent }),
    },
    source,
  );
}

function recordRefresh(
  deps: RefreshHtmlManualPodDeps,
  crawlRunId: string,
  input: Parameters<typeof computeManualRefreshChangeSummary>[0],
): ReturnType<typeof computeManualRefreshChangeSummary> {
  const changeSummary = computeManualRefreshChangeSummary(input);
  updateHtmlManualRefreshState(deps.store, deps.capsuleId, deps.sourceId, {
    lastRefreshedAt: input.refreshedAt,
    lastCrawlRunId: crawlRunId,
    changeSummaryJson: JSON.stringify(changeSummary),
  });
  return changeSummary;
}

async function refreshHtmlManualPodInTurn(
  deps: RefreshHtmlManualPodDeps,
): Promise<RefreshHtmlManualPodResult> {
  const { store, capsuleId, sourceId } = deps;
  const resolved = resolveRefreshSource(deps);
  const priorFingerprints = readManualPageFingerprints(store, capsuleId, sourceId);
  const now = (deps.now ?? store._internal.now)();
  const crawlRunId = deps.idSource?.() ?? randomUUID();

  const crawl = await crawlRefreshSource(deps, resolved.source);

  const willApply = shouldApply(crawl);
  const confirmedWithdrawals = await withdrawConfirmedPages(
    deps,
    resolved.rootPath,
    crawl,
    crawlRunId,
  );
  const applied: AppliedRefresh = willApply
    ? await applyRefresh(deps, resolved.rootPath, crawl, crawlRunId, priorFingerprints)
    : {
        result: undefined,
        failedRelativePaths: new Set<string>(),
        newPages: pagesToFingerprints(crawl),
      };

  const changeSummary = recordRefresh(deps, crawlRunId, {
    priorFingerprints,
    newPages: applied.newPages,
    crawl,
    indexing: applied.result,
    failedRelativePaths: applied.failedRelativePaths,
    sourceKind: resolved.source.scope.kind,
    applied: willApply,
    confirmedWithdrawals,
    refreshedAt: now,
  });

  const capsule = getCapsule(store, capsuleId);
  if (capsule === undefined) {
    throw new KnowledgeStoreError("manual capsule vanished during refresh");
  }
  return {
    capsuleId,
    sourceId,
    crawl,
    ...(applied.result !== undefined ? { indexing: applied.result } : {}),
    summary: buildKnowledgePodSummary(store, capsule),
    progress: buildHtmlManualIndexingProgress(crawl, applied.result),
    changeSummary,
    applied: willApply,
  };
}
