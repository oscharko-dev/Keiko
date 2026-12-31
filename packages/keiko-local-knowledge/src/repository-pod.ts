// Real-working-tree repository Knowledge Pod (Issue #2569, ADR-0152 D8).
//
// The pod attaches the existing `repository` source scope and drives the existing discovery,
// parser, chunker, lexical/vector, embedding-batcher, checkpoint, and pruning lanes. Refresh
// classification uses the shared fingerprint diff. Only the fingerprint baseline and body-free run
// record are pod-specific package-owned sidecars.

import { randomUUID } from "node:crypto";

import type {
  EmbeddingModelIdentity,
  KnowledgeCapsuleId,
  KnowledgePodModelUsePolicy,
  KnowledgePodSummary,
  KnowledgeSourceId,
  KnowledgeSourceScope,
  SharedPodRefreshTerminal,
} from "@oscharko-dev/keiko-contracts";
import { isKnowledgePodEvidenceSafeText } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-pods";
import { isSafeScopePath } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-paths";
import { standardPodModelUsePolicy } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { OpenAIEmbeddingAdapter } from "@oscharko-dev/keiko-model-gateway";
import type { WorkspaceFs } from "@oscharko-dev/keiko-workspace";

import { createCapsule, deleteCapsule, getCapsule } from "./capsule-lifecycle.js";
import { deleteDocumentRow, listPersistedDocumentsForSource } from "./discovery/persist.js";
import {
  DEFAULT_DISCOVERY_OPTIONS,
  documentIdFor,
  type DiscoveryErrorCode,
  type DiscoveryOptions,
} from "./discovery/types.js";
import { KnowledgeStoreError } from "./errors.js";
import { diffFingerprintSets, type FingerprintSetDelta } from "./fingerprint-diff.js";
import { drainIndexingRun } from "./indexing/drain-indexing.js";
import { inPodRefreshTurn } from "./indexing/pod-refresh-turn.js";
import {
  readRepositoryFileFingerprints,
  replaceRepositoryFileFingerprints,
  repositoryFingerprintSetDigest,
  scanRepositoryFingerprints,
  type RepositoryFileFingerprint,
} from "./indexing/repository-fingerprints.js";
import type { ContextualRetrievalOptions } from "./indexing/contextual-retrieval.js";
import {
  runIndexingJob,
  type IndexingEvent,
  type IndexingResult,
  type PodReplacementIdentity,
} from "./indexing/index.js";
import {
  emitKnowledgeLogEvent,
  knowledgeLogCorrelationId,
  type KnowledgeLogSink,
} from "./knowledge-log.js";
import { buildKnowledgePodSummary } from "./knowledge-pods.js";
import type { ParserRegistry } from "./parsers/index.js";
import type { AuditEventSink } from "./privacy/index.js";
import { addSourceToCapsule, listCapsuleSources } from "./source-lifecycle.js";
import type { SearchModelReader } from "./indexing/active-runs.js";
import type { KnowledgeStore } from "./store.js";

const REPOSITORY_FINGERPRINT_DIFF_COMPLETED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "repository.fingerprint-diff.completed",
  category: "indexing",
  owner: "keiko-local-knowledge",
  emitter: "repository-pod.logFingerprintDiffCompleted",
  fields: {
    added: { type: "integer", dataClass: "count", required: true },
    changed: { type: "integer", dataClass: "count", required: true },
    removed: { type: "integer", dataClass: "count", required: true },
    moved: { type: "integer", dataClass: "count", required: true },
    unchanged: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["repository-fingerprint-diff"],
  proofIds: ["repository.fingerprint-diff.completed.counts"],
  releaseImpact: "patch",
});

export interface RepositoryPodDeps {
  readonly store: KnowledgeStore;
  readonly capsuleId: KnowledgeCapsuleId;
  readonly sourceId: KnowledgeSourceId;
  readonly now?: (() => number) | undefined;
  readonly idSource?: (() => string) | undefined;
  readonly auditSink?: AuditEventSink | undefined;
  readonly logSink?: KnowledgeLogSink | undefined;
}

export interface RepositoryPodIndexingDeps extends RepositoryPodDeps {
  readonly parserRegistry: ParserRegistry;
  readonly embeddingAdapter: OpenAIEmbeddingAdapter;
  readonly embeddingPreflightCacheScope?: object | undefined;
  readonly workspaceFs: WorkspaceFs;
  readonly trackedPaths?: ReadonlySet<string> | undefined;
  readonly discoveryOptions?: Omit<DiscoveryOptions, "respectGitIgnore" | "signal"> | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly onIndexEvent?: ((event: IndexingEvent) => void) | undefined;
  // Threaded to `runIndexingJob` so a repository-scoped capsule honours the same
  // `contextualRetrieval` capsule setting as every folder-scoped capsule. Without this the option
  // was accepted at the PATCH layer and reported by `contextualRetrievalHealth`, but silently
  // dropped on refresh — an unresolved parity gap between repository pods and folder pods
  // (Issue #2633, epic Outcome 2).
  readonly contextualRetrieval?: ContextualRetrievalOptions | undefined;
  // A full re-embed or rebuild must reach every file, unchanged ones included: without it an
  // unchanged file keeps vectors from the previous embedding model while the capsule already
  // names the new one (#4885 FU-1219-11).
  readonly force?: boolean | undefined;
  readonly replacementIdentity?: PodReplacementIdentity | undefined;
  readonly searchModel?: SearchModelReader | undefined;
  /** The caller's id of this refresh, used for its wait when the run has no id yet. */
  readonly correlationId?: string | undefined;
}

export interface CreateRepositoryPodShellInput {
  readonly displayName: string;
  readonly repositoryRoot: string;
  readonly includeGlobs?: readonly string[] | undefined;
  readonly excludeGlobs?: readonly string[] | undefined;
  readonly embeddingModelIdentity: EmbeddingModelIdentity;
  readonly modelUsePolicy?: KnowledgePodModelUsePolicy | undefined;
}

export interface RepositoryPodChangeCounts {
  readonly addedFiles: number;
  readonly changedFiles: number;
  readonly removedFiles: number;
  readonly unchangedFiles: number;
  readonly failedDocuments: number;
  readonly rejectedEntries: number;
}

// `outcome` mixes ONE kind-specific healthy terminal (`succeeded`) with the shared
// pod-refresh vocabulary reused across pod kinds. The shared terminals are pinned in contracts as
// `SHARED_POD_REFRESH_TERMINALS` so the projection-parity guard in `knowledge-pods.test.ts` can
// prove both this enum and `ManualRefreshOutcome` accept every shared terminal without hard
// coding them in the test (Issue #2633 — Knowledge M2.12).
export interface RepositoryPodRunRecord {
  readonly runId: string;
  readonly outcome: "succeeded" | SharedPodRefreshTerminal;
  readonly applied: boolean;
  readonly counts: RepositoryPodChangeCounts;
  readonly fingerprintSetDigest: string;
  readonly completedAt: number;
}

export interface RepositoryPodRefreshResult {
  readonly run: RepositoryPodRunRecord;
  readonly indexing: IndexingResult;
  readonly summary: KnowledgePodSummary;
}

export interface RefreshRepositoryPodInput {
  readonly runId?: string | undefined;
}

function repositoryScope(input: CreateRepositoryPodShellInput): KnowledgeSourceScope {
  if (!isSafeScopePath(input.repositoryRoot)) {
    throw new KnowledgeStoreError("repository root failed the safe-path gate");
  }
  return {
    kind: "repository",
    repositoryRoot: input.repositoryRoot,
    ...(input.includeGlobs === undefined ? {} : { includeGlobs: input.includeGlobs }),
    ...(input.excludeGlobs === undefined ? {} : { excludeGlobs: input.excludeGlobs }),
  };
}

function requireEvidenceSafeName(displayName: string): void {
  if (!isKnowledgePodEvidenceSafeText(displayName)) {
    throw new KnowledgeStoreError("repository pod display name is not evidence-safe");
  }
}

export function createRepositoryPodShell(
  deps: RepositoryPodDeps,
  input: CreateRepositoryPodShellInput,
): KnowledgePodSummary {
  requireEvidenceSafeName(input.displayName);
  createCapsule(
    deps.store,
    {
      id: deps.capsuleId,
      displayName: input.displayName,
      tags: [],
      retrievalEffort: "default",
      outputMode: "answers",
      answerGroundingPolicy: "require-citations-or-state-no-evidence",
      modelUsePolicy: input.modelUsePolicy ?? standardPodModelUsePolicy(),
      embeddingModelIdentity: input.embeddingModelIdentity,
      lifecycleState: "draft",
      storageReference: `capsules/${deps.capsuleId}`,
    },
    deps.auditSink,
  );
  addSourceToCapsule(
    deps.store,
    deps.capsuleId,
    {
      id: deps.sourceId,
      displayName: input.displayName,
      tags: [],
      scope: repositoryScope(input),
    },
    deps.auditSink,
  );
  return buildSummary(deps.store, deps.capsuleId);
}

function buildSummary(store: KnowledgeStore, capsuleId: KnowledgeCapsuleId): KnowledgePodSummary {
  const capsule = getCapsule(store, capsuleId);
  if (capsule === undefined) throw new KnowledgeStoreError("repository capsule vanished");
  return buildKnowledgePodSummary(store, capsule);
}

function requireRepositoryScope(
  deps: RepositoryPodDeps,
): Extract<KnowledgeSourceScope, { readonly kind: "repository" }> {
  const source = listCapsuleSources(deps.store, deps.capsuleId).find(
    (candidate) => candidate.id === deps.sourceId,
  );
  if (source?.scope.kind !== "repository") {
    throw new KnowledgeStoreError("repository pod source is missing or has the wrong scope");
  }
  return source.scope;
}

function resolvedDiscoveryOptions(deps: RepositoryPodIndexingDeps): DiscoveryOptions {
  const configured = deps.discoveryOptions ?? DEFAULT_DISCOVERY_OPTIONS;
  return {
    maxDepth: configured.maxDepth,
    maxFiles: configured.maxFiles,
    respectGitIgnore: true,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
  };
}

interface RepositoryIndexing {
  readonly result: IndexingResult;
  readonly failedRelativePaths: ReadonlySet<string>;
  readonly walk: RepositoryWalk;
}

interface RepositoryWalk {
  readonly discoveredPaths: Set<string>;
  readonly storedPaths: Set<string>;
  vanishedPaths: ReadonlySet<string>;
  enumerationComplete: boolean;
}

type DiscoveryFailureCode = `DISCOVERY_FAILED:${DiscoveryErrorCode}`;

// A discovery failure preserves completeness only when it rejects one known entry without
// interrupting enumeration. Deny by default so a new DiscoveryErrorCode cannot silently permit
// baseline replacement or destructive pruning.
const COMPLETE_DISCOVERY_FAILURE_CODES: ReadonlySet<DiscoveryFailureCode> = new Set([
  "DISCOVERY_FAILED:PATH_ESCAPE",
  "DISCOVERY_FAILED:POLICY_DENIED",
  "DISCOVERY_FAILED:OVERSIZED_FILE",
  "DISCOVERY_FAILED:UNSUPPORTED_FORMAT",
  // A discovered file whose content could not be processed. One damaged file must not keep the
  // documents of every deleted file searchable.
  "DISCOVERY_FAILED:MALFORMED_INPUT",
  "DISCOVERY_FAILED:PARSER_FAILED",
  "DISCOVERY_FAILED:PARSER_TIMEOUT",
  "DISCOVERY_FAILED:ENCRYPTED_DOCUMENT",
]);

function marksEnumerationIncomplete(code: string): boolean {
  return (
    code.startsWith("DISCOVERY_FAILED:") &&
    !COMPLETE_DISCOVERY_FAILURE_CODES.has(code as DiscoveryFailureCode)
  );
}

function observeRepositoryWalk(
  deps: RepositoryPodIndexingDeps,
  walk: RepositoryWalk,
  event: IndexingEvent,
): void {
  if (event.kind === "job-started") {
    const { store, capsuleId, sourceId } = deps;
    const stored = listPersistedDocumentsForSource(store._internal.db, capsuleId, sourceId);
    for (const { document_path: path } of stored) walk.storedPaths.add(path);
  }
  if (event.kind === "document-discovered") walk.discoveredPaths.add(event.relativePath);
  if (event.kind === "document-failed" && marksEnumerationIncomplete(event.error.code)) {
    walk.enumerationComplete = false;
  }
  deps.onIndexEvent?.(event);
}

function runRepositoryIndexing<T>(
  deps: RepositoryPodIndexingDeps,
  discoveryOptions: DiscoveryOptions,
  publish: (indexed: RepositoryIndexing) => T,
): Promise<T> {
  const walk: RepositoryWalk = {
    discoveredPaths: new Set(),
    storedPaths: new Set(),
    vanishedPaths: new Set(),
    enumerationComplete: true,
  };
  return drainIndexingRun(
    runIndexingJob({
      capsuleId: deps.capsuleId,
      sourceIds: [deps.sourceId],
      parserRegistry: deps.parserRegistry,
      workspaceFs: deps.workspaceFs,
      embeddingAdapter: deps.embeddingAdapter,
      ...(deps.embeddingPreflightCacheScope === undefined
        ? {}
        : { embeddingPreflightCacheScope: deps.embeddingPreflightCacheScope }),
      store: deps.store,
      force: deps.force === true,
      ...(deps.replacementIdentity === undefined
        ? {}
        : { replacementIdentity: deps.replacementIdentity }),
      ...(deps.searchModel === undefined ? {} : { searchModel: deps.searchModel }),
      discoveryOptions,
      onVanishedPaths: (_source, paths) => {
        walk.vanishedPaths = paths;
      },
      ...(deps.auditSink === undefined ? {} : { auditSink: deps.auditSink }),
      ...(deps.logSink === undefined ? {} : { logSink: deps.logSink }),
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
      ...(deps.now === undefined ? {} : { now: deps.now }),
      ...(deps.idSource === undefined ? {} : { idSource: deps.idSource }),
      ...(deps.contextualRetrieval === undefined
        ? {}
        : { contextualRetrieval: deps.contextualRetrieval }),
    }),
    (event) => {
      observeRepositoryWalk(deps, walk, event);
    },
    ({ result, failedRelativePaths }) => {
      if (result === undefined)
        throw new KnowledgeStoreError("repository indexing ended without result");
      return publish({ result, failedRelativePaths, walk });
    },
  );
}

function fingerprintMap(
  fingerprints: readonly RepositoryFileFingerprint[],
): ReadonlyMap<string, string> {
  return new Map(fingerprints.map((item) => [item.relativePath, item.contentFingerprint]));
}

function failedWithheldBaseline(
  fingerprints: readonly RepositoryFileFingerprint[],
  failedRelativePaths: ReadonlySet<string>,
): readonly RepositoryFileFingerprint[] {
  return fingerprints.filter((item) => !failedRelativePaths.has(item.relativePath));
}

function pruneRemovedDocuments(deps: RepositoryPodDeps, removedPaths: readonly string[]): void {
  for (const relativePath of removedPaths) {
    const documentId = documentIdFor({
      capsuleId: deps.capsuleId,
      sourceId: deps.sourceId,
      relativePath,
    });
    deleteDocumentRow(deps.store._internal.db, deps.capsuleId, documentId);
  }
}

// A fingerprint scan cannot establish absence for a path seen in the subsequent indexing walk.
// Stored paths let a later complete refresh account for removals outside the fingerprint baseline,
// including files whose fingerprints were withheld after an indexing failure.
function pathsRemovedSince({ prior, scan, indexed }: RepositoryRefreshView): readonly string[] {
  const present = new Set([
    ...indexed.walk.discoveredPaths,
    ...indexed.walk.vanishedPaths,
    ...indexed.failedRelativePaths,
  ]);
  for (const { relativePath } of scan.fingerprints) present.add(relativePath);
  const known = new Set([...prior.keys(), ...indexed.walk.storedPaths]);
  return [...known].filter((path) => !present.has(path));
}

// Job-scoped: correlated to the refresh run, not the document, since a fingerprint diff is a
// whole-source-scan fact rather than a per-document one. Category "indexing" matches the op
// prefix and every other repository-pod-adjacent line this package already writes from
// `orchestrator.ts`'s `logIndexing`.
function logFingerprintDiffCompleted(
  deps: RepositoryPodDeps,
  runId: string,
  delta: FingerprintSetDelta,
): void {
  emitKnowledgeLogEvent(
    deps.logSink,
    activityLogEvent(
      REPOSITORY_FINGERPRINT_DIFF_COMPLETED_OPERATION,
      { correlationId: knowledgeLogCorrelationId(runId) },
      {
        added: delta.added,
        changed: delta.changed,
        removed: delta.removed,
        moved: delta.moved,
        unchanged: delta.unchanged,
      },
    ),
  );
}

// The one delta this run reports — from `prior` to the EFFECTIVE next baseline (the
// failure-withheld set the caller is about to persist, never the raw scan). `removed` is the one
// count taken from the scan: a withheld file is still there. Computed once and reused for both the
// logged event and the persisted `RepositoryPodChangeCounts` so the two can never disagree with
// each other about whether something was removed.
function effectiveFingerprintDelta(
  prior: ReadonlyMap<string, RepositoryFileFingerprint>,
  next: readonly RepositoryFileFingerprint[],
  removed: number,
): FingerprintSetDelta {
  const delta = diffFingerprintSets(fingerprintMap([...prior.values()]), fingerprintMap(next), {
    detectMoves: false,
  });
  return { ...delta, removed };
}

function runCounts(
  deps: RepositoryPodDeps,
  runId: string,
  prior: ReadonlyMap<string, RepositoryFileFingerprint>,
  next: readonly RepositoryFileFingerprint[],
  result: IndexingResult,
  rejectedEntries: number,
  removed: number,
): RepositoryPodChangeCounts {
  const delta = effectiveFingerprintDelta(prior, next, removed);
  logFingerprintDiffCompleted(deps, runId, delta);
  return {
    addedFiles: delta.added,
    changedFiles: delta.changed,
    removedFiles: delta.removed,
    unchangedFiles: delta.unchanged,
    failedDocuments: result.failedDocuments,
    rejectedEntries,
  };
}

function persistRun(deps: RepositoryPodDeps, record: RepositoryPodRunRecord): void {
  deps.store._internal.db
    .prepare(
      `INSERT INTO repository_pod_runs (
         capsule_id, source_id, run_id, outcome, applied, added_files, changed_files,
         removed_files, unchanged_files, failed_documents, rejected_entries,
         fingerprint_set_digest, completed_at
       ) VALUES (
         :capsule_id, :source_id, :run_id, :outcome, :applied, :added_files, :changed_files,
         :removed_files, :unchanged_files, :failed_documents, :rejected_entries,
         :fingerprint_set_digest, :completed_at
       )`,
    )
    .run({
      capsule_id: deps.capsuleId,
      source_id: deps.sourceId,
      run_id: record.runId,
      outcome: record.outcome,
      applied: record.applied ? 1 : 0,
      added_files: record.counts.addedFiles,
      changed_files: record.counts.changedFiles,
      removed_files: record.counts.removedFiles,
      unchanged_files: record.counts.unchangedFiles,
      failed_documents: record.counts.failedDocuments,
      rejected_entries: record.counts.rejectedEntries,
      fingerprint_set_digest: record.fingerprintSetDigest,
      completed_at: record.completedAt,
    });
}

function buildRunRecord(
  deps: RepositoryPodDeps,
  runId: string,
  indexing: IndexingResult,
  counts: RepositoryPodChangeCounts,
  persisted: readonly RepositoryFileFingerprint[],
  applied: boolean,
): RepositoryPodRunRecord {
  const outcome = applied && counts.failedDocuments > 0 ? "partial" : indexing.status;
  return {
    runId,
    outcome,
    applied,
    counts,
    fingerprintSetDigest: repositoryFingerprintSetDigest(persisted),
    completedAt: (deps.now ?? deps.store._internal.now)(),
  };
}

function indexingResultCanApply(
  result: IndexingResult,
  rejectedEntries: number,
  enumerationComplete: boolean,
): boolean {
  if (!enumerationComplete) return false;
  if (result.status === "succeeded") return true;
  return (
    result.status === "failed" &&
    result.processedDocuments === 0 &&
    result.skippedDocuments > 0 &&
    result.failedDocuments === rejectedEntries &&
    result.lastError?.code === "DISCOVERY_FAILED:PATH_ESCAPE"
  );
}

export async function refreshRepositoryPod(
  deps: RepositoryPodIndexingDeps,
  input: RefreshRepositoryPodInput = {},
): Promise<RepositoryPodRefreshResult> {
  // The fingerprint scan runs before the index job exists, so the turn covers the scan as well.
  return inPodRefreshTurn({ ...deps, runId: input.runId ?? deps.correlationId }, () =>
    refreshRepositoryPodInTurn(deps, input),
  );
}

async function refreshRepositoryPodInTurn(
  deps: RepositoryPodIndexingDeps,
  input: RefreshRepositoryPodInput,
): Promise<RepositoryPodRefreshResult> {
  const scope = requireRepositoryScope(deps);
  const discovery = resolvedDiscoveryOptions(deps);
  const prior = readRepositoryFileFingerprints(deps.store, deps.capsuleId, deps.sourceId);
  const scan = await scanRepositoryFingerprints({
    fs: deps.workspaceFs,
    scope,
    discovery,
    ...(deps.trackedPaths === undefined ? {} : { trackedPaths: deps.trackedPaths }),
  });
  const runId = input.runId ?? deps.idSource?.() ?? randomUUID();
  return runRepositoryIndexing(deps, discovery, (indexed) =>
    publishRefresh(deps, runId, { prior, scan, indexed }),
  );
}

interface RepositoryRefreshView {
  readonly prior: ReadonlyMap<string, RepositoryFileFingerprint>;
  readonly scan: Awaited<ReturnType<typeof scanRepositoryFingerprints>>;
  readonly indexed: RepositoryIndexing;
}

function publishRefresh(
  deps: RepositoryPodIndexingDeps,
  runId: string,
  view: RepositoryRefreshView,
): RepositoryPodRefreshResult {
  const { prior, scan, indexed } = view;
  const { result } = indexed;
  const next = failedWithheldBaseline(scan.fingerprints, indexed.failedRelativePaths);
  const enumerationComplete = scan.complete && indexed.walk.enumerationComplete;
  const applied = indexingResultCanApply(result, scan.rejectedEntries, enumerationComplete);
  const removedPaths = applied ? pathsRemovedSince(view) : [];
  if (applied) {
    replaceRepositoryFileFingerprints(
      deps.store,
      deps.capsuleId,
      deps.sourceId,
      next,
      runId,
      () => {
        pruneRemovedDocuments(deps, removedPaths);
      },
    );
  }
  const persisted = applied ? next : [...prior.values()];
  const counts = runCounts(
    deps,
    runId,
    prior,
    persisted,
    result,
    scan.rejectedEntries,
    removedPaths.length,
  );
  const run = buildRunRecord(deps, runId, result, counts, persisted, applied);
  persistRun(deps, run);
  return { run, indexing: result, summary: buildSummary(deps.store, deps.capsuleId) };
}

// Scope args stay positional to match the package's `list*` reader convention
// (`listConnectorSourceMetadata(store, capsuleId)`), which the barrel-surface gate in
// `index.test.ts` enforces as the Foundry-IQ no-global-pool proxy: every `list*` export other than
// the top-level capsule/set enumerations must take its scope explicitly.
export function listRepositoryPodRuns(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  sourceId: KnowledgeSourceId,
): readonly RepositoryPodRunRecord[] {
  interface Row {
    readonly run_id: string;
    readonly outcome: RepositoryPodRunRecord["outcome"];
    readonly applied: number;
    readonly added_files: number;
    readonly changed_files: number;
    readonly removed_files: number;
    readonly unchanged_files: number;
    readonly failed_documents: number;
    readonly rejected_entries: number;
    readonly fingerprint_set_digest: string;
    readonly completed_at: number;
  }
  const rows = store._internal.db
    .prepare(
      `SELECT run_id, outcome, applied, added_files, changed_files, removed_files,
              unchanged_files, failed_documents, rejected_entries, fingerprint_set_digest,
              completed_at
       FROM repository_pod_runs
       WHERE capsule_id = :capsule_id AND source_id = :source_id
       ORDER BY completed_at ASC, run_id ASC`,
    )
    .all({ capsule_id: capsuleId, source_id: sourceId }) as unknown as readonly Row[];
  return rows.map((row) => ({
    runId: row.run_id,
    outcome: row.outcome,
    applied: row.applied === 1,
    counts: {
      addedFiles: row.added_files,
      changedFiles: row.changed_files,
      removedFiles: row.removed_files,
      unchangedFiles: row.unchanged_files,
      failedDocuments: row.failed_documents,
      rejectedEntries: row.rejected_entries,
    },
    fingerprintSetDigest: row.fingerprint_set_digest,
    completedAt: row.completed_at,
  }));
}

export function deleteRepositoryPod(deps: RepositoryPodDeps): void {
  deleteCapsule(deps.store, deps.capsuleId, deps.auditSink);
}
