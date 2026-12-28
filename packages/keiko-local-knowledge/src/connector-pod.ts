// Connector-backed Knowledge Pods (Epic #2238, Issue #2242, ADR-0128 D5).
//
// Turns one applied connector sync run into local Knowledge Pod state by REUSING the existing
// machinery end to end — the same shape as the Epic #1853/#1856 HTML-manual pods:
//
//   - fetched items are mounted through `createManualPageWorkspaceFs` under a synthetic root and
//     a `files` scope flows through `runIndexingJob` — the same parser registry (HTML parser for
//     storage-format bodies), chunker, lexical + vector indexing, incremental skip, and pruning a
//     folder or manual source already uses. No second ingestion or retrieval path.
//   - change classification reuses the SHARED fingerprint-diff engine (`fingerprint-diff.ts`,
//     extracted from the #1856 manual refresh) with `detectMoves: false` — provider item ids are
//     stable, so the moved category cannot occur (ADR-0128 D5).
//   - a completed enumeration withdraws omitted or explicitly denied items before indexing.
//     Temporarily unreadable items remain in scope and retain their previous readings.
//   - incremental carry-forward (#2243, Jira): a re-fetch-narrowed run passes the
//     enumeration-confirmed-but-unchanged keys as `carriedItemKeys`. Their prior fingerprints
//     join the run's fingerprint view (diffing as unchanged and surviving the baseline replace),
//     their documents stay indexed untouched, and the orchestrator's discovery prune stands down
//     for the run (`retainUndiscoveredDocuments`) because the mounted scope deliberately covers
//     only re-fetched items. Full-fetch runs (Confluence, initial Jira) behave exactly as before.
//
// Commit discipline (ADR-0128 D5): only an applicable enumeration can withdraw individual
// readings. A run whose indexing fails can leave those withdrawals committed, but publishes
// no replacement baseline and still reports zero added/changed/removed in its sync summary.

import { createHash, randomUUID } from "node:crypto";

import type {
  AtlassianSyncChangeCounts,
  AtlassianSyncChangeSummary,
  AtlassianSyncFailureReason,
  AtlassianSyncTerminalStatus,
  EmbeddingModelIdentity,
  KnowledgeCapsuleId,
  KnowledgePodModelUsePolicy,
  KnowledgePodSummary,
  KnowledgeSourceId,
} from "@oscharko-dev/keiko-contracts";
import {
  ATLASSIAN_CONNECTOR_SCHEMA_VERSION,
  atlassianSyncItemPath,
  isSafeAtlassianItemId,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import { htmlManualReachableFilesScope } from "@oscharko-dev/keiko-contracts/runtime/html-manual-source";
import { isKnowledgePodEvidenceSafeText } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-pods";
import { standardPodModelUsePolicy } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import type { OpenAIEmbeddingAdapter } from "@oscharko-dev/keiko-model-gateway";

import { createCapsule, getCapsule, updateCapsuleState } from "./capsule-lifecycle.js";
import { createManualPageWorkspaceFs, type CrawledManualPage } from "./crawl/index.js";
import {
  computeConnectorItemFingerprint,
  computeConnectorRunFingerprint,
  deleteConnectorItemFingerprints,
  readConnectorItemFingerprints,
  replaceConnectorItemFingerprints,
  type ConnectorItemFingerprint,
} from "./connector-item-fingerprints.js";
import {
  persistConnectorSourceMetadata,
  readConnectorSourceMetadata,
  updateConnectorSyncState,
  type ConnectorSourceDefinition,
  type ConnectorSourceMetadata,
} from "./connector-source-metadata.js";
import { documentIdFor } from "./discovery/index.js";
import { deleteDocumentRow, listPersistedDocumentsForSource } from "./discovery/persist.js";
import { diffFingerprintSets } from "./fingerprint-diff.js";
import { KnowledgeStoreError } from "./errors.js";
import { inTransaction } from "./embedding-migration-record.js";
import { drainIndexingRun, type DrainedIndexing } from "./indexing/drain-indexing.js";
import { settleEmbeddingSpacePin } from "./indexing/embedding-space-pin.js";
import { emitIndexingActivity } from "./indexing/orchestrator-activity-log.js";
import { inPodRefreshTurn, whenNoRunWritesPod } from "./indexing/pod-refresh-turn.js";
import { settledPodState } from "./indexing/settled-pod-state.js";
import type { SearchModelReader } from "./indexing/active-runs.js";
import {
  runIndexingJob,
  type IndexingEvent,
  type IndexingResult,
  type PodReplacementIdentity,
} from "./indexing/index.js";
import { givenRunPorts } from "./indexing/run-ports.js";
import { buildKnowledgePodSummary } from "./knowledge-pods.js";
import type { AuditEventSink } from "./privacy/index.js";
import type { ParserRegistry } from "./parsers/index.js";
import {
  addSourceToCapsule,
  listCapsuleSources,
  updateSourceScopeInCapsule,
} from "./source-lifecycle.js";
import type { KnowledgeStore } from "./store.js";
import { knowledgeLogCorrelationId, logDigest, type KnowledgeLogSink } from "./knowledge-log.js";

// Synthetic absolute mount root (never touches disk; the in-memory page fs serves the bytes).
const CONNECTOR_VIRTUAL_ROOT_PREFIX = "/keiko-connector-pod";

export interface ConnectorPodDeps {
  readonly store: KnowledgeStore;
  readonly capsuleId: KnowledgeCapsuleId;
  readonly sourceId: KnowledgeSourceId;
  readonly now?: (() => number) | undefined;
  readonly idSource?: (() => string) | undefined;
  readonly auditSink?: AuditEventSink | undefined;
  readonly logSink?: KnowledgeLogSink | undefined;
}

export interface ConnectorPodIndexingDeps extends ConnectorPodDeps {
  readonly parserRegistry: ParserRegistry;
  readonly embeddingAdapter: OpenAIEmbeddingAdapter;
  /** Which model questions are asked with while the pod is written. */
  readonly searchModel?: SearchModelReader | undefined;
  /** The central model this run moves a pod left on an older one onto (#4821). */
  readonly replacementIdentity?: PodReplacementIdentity | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly onIndexEvent?: ((event: IndexingEvent) => void) | undefined;
}

// One fetched, normalized item as handed over by the sync lane (bytes are the composed HTML
// document; `relativePath` is the id-derived, rename-stable mount path).
export interface ConnectorSyncContentItem {
  readonly itemKey: string;
  readonly relativePath: string;
  readonly title: string;
  readonly bytes: Uint8Array;
  readonly webuiPath?: string | undefined;
  // Adapter-validated, bounded citation-metadata projection (#2243) persisted beside the item
  // fingerprint for citation display — field values and identifiers only, never a body.
  readonly citationMetadataJson?: string | undefined;
}

// ─── Pod shell ─────────────────────────────────────────────────────────────────
export interface CreateConnectorPodShellInput {
  readonly definition: ConnectorSourceDefinition;
  readonly displayName: string;
  readonly embeddingModelIdentity: EmbeddingModelIdentity;
  readonly modelUsePolicy?: KnowledgePodModelUsePolicy | undefined;
}

// Create the connector pod shell: a draft capsule plus the persisted approved sync scope. The
// capsule_sources row (and all content) attaches on the first APPLIED run, so a shell whose
// first sync fails still projects as a draft/unavailable pod with its approved scope intact.
export function createConnectorPodShell(
  deps: ConnectorPodDeps,
  input: CreateConnectorPodShellInput,
): KnowledgePodSummary {
  createCapsule(
    deps.store,
    {
      id: deps.capsuleId,
      displayName: input.displayName,
      tags: [],
      retrievalEffort: "default",
      outputMode: "answers",
      answerGroundingPolicy: "require-citations-or-state-no-evidence",
      // Connector content is workspace knowledge, not sealed-sensitive by default; a caller may
      // pin a sealed policy for a confidential space (mirrors the manual-pod default).
      modelUsePolicy: input.modelUsePolicy ?? standardPodModelUsePolicy(),
      embeddingModelIdentity: input.embeddingModelIdentity,
      lifecycleState: "draft",
      storageReference: `capsules/${deps.capsuleId}`,
    },
    deps.auditSink,
  );
  persistConnectorSourceMetadata(deps.store, deps.capsuleId, deps.sourceId, input.definition);
  return buildConnectorPodSummary(deps.store, deps.capsuleId);
}

function buildConnectorPodSummary(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
): KnowledgePodSummary {
  const capsule = getCapsule(store, capsuleId);
  if (capsule === undefined) {
    throw new KnowledgeStoreError("connector capsule vanished during sync");
  }
  return buildKnowledgePodSummary(store, capsule);
}

// Reconstruct the approved scope from persisted state ONLY — a sync request can never supply or
// widen the scope (Epic #1856 scope-preservation rule applied to connectors).
export function requireConnectorSourceMetadata(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  sourceId: KnowledgeSourceId,
): ConnectorSourceMetadata {
  const metadata = readConnectorSourceMetadata(store, capsuleId, sourceId);
  if (metadata === undefined) {
    throw new KnowledgeStoreError("no approved connector source to sync");
  }
  return metadata;
}

// ─── Applied run ───────────────────────────────────────────────────────────────
export interface ConnectorSyncRunInput {
  readonly runId?: string | undefined;
  readonly items: readonly ConnectorSyncContentItem[];
  // Item keys the run enumerated within the approved scope (404-vanished items excluded by the
  // lane). Removal detection compares the persisted set against this set UNIONED with the
  // carried keys below.
  readonly enumeratedItemKeys: readonly string[];
  // Item-level terminal failures: permission-denied keys count as denied, everything else failed.
  readonly deniedItemKeys: readonly string[];
  readonly failedItemKeys: readonly string[];
  // Incremental re-sync (#2243): enumeration-confirmed item keys whose provider `updated`
  // watermark showed no change, so their content was NOT re-fetched. Their prior fingerprint
  // entries carry forward into the new baseline (they diff as unchanged), their indexed documents
  // stay untouched, and the orchestrator's discovery prune stands down for the run.
  readonly carriedItemKeys?: readonly string[] | undefined;
  // Verbatim provider `updated` watermark observed by this run's complete enumeration. Persisted
  // only when the run applies — an unapplied run can never advance the incremental cutoff.
  readonly providerWatermark?: string | undefined;
}

export type ConnectorSyncEnumeration = Pick<
  ConnectorSyncRunInput,
  "enumeratedItemKeys" | "carriedItemKeys" | "failedItemKeys" | "deniedItemKeys"
>;

export interface ConnectorSyncApplyResult {
  readonly changeSummary: AtlassianSyncChangeSummary;
  readonly indexing?: IndexingResult | undefined;
  readonly summary: KnowledgePodSummary;
}

function itemsToPages(items: readonly ConnectorSyncContentItem[]): readonly CrawledManualPage[] {
  return items.map((item) => ({
    canonicalKey: item.itemKey,
    relativePath: item.relativePath,
    bytes: item.bytes,
    contentType: "text/html",
    depth: 0,
    title: item.title,
  }));
}

function itemFingerprints(
  items: readonly ConnectorSyncContentItem[],
): readonly ConnectorItemFingerprint[] {
  return items.map((item) => ({
    itemKey: item.itemKey,
    contentFingerprint: computeConnectorItemFingerprint(item.bytes),
    byteLength: item.bytes.byteLength,
    relativePath: item.relativePath,
    ...(item.webuiPath === undefined ? {} : { webuiPath: item.webuiPath }),
    ...(item.citationMetadataJson === undefined
      ? {}
      : { citationMetadataJson: item.citationMetadataJson }),
  }));
}

// Carried-forward baseline entries for an incremental run: the prior fingerprints of enumerated
// items that were not re-fetched. Only prior-present keys can carry (a carried key without a
// baseline entry is simply absent — the adapter force-fetches such keys next run).
function carriedFingerprintsFrom(
  prior: ReadonlyMap<string, ConnectorItemFingerprint>,
  carriedItemKeys: readonly string[],
): readonly ConnectorItemFingerprint[] {
  return carriedItemKeys
    .map((key) => prior.get(key))
    .filter((item): item is ConnectorItemFingerprint => item !== undefined);
}

function connectorSourceIsAttached(deps: ConnectorPodDeps): boolean {
  return listCapsuleSources(deps.store, deps.capsuleId).some(
    (source) => source.id === deps.sourceId,
  );
}

function ensureConnectorSourceAttached(
  deps: ConnectorPodDeps,
  displayName: string,
  scope: NonNullable<ReturnType<typeof htmlManualReachableFilesScope>>,
): void {
  if (connectorSourceIsAttached(deps)) {
    updateSourceScopeInCapsule(deps.store, deps.capsuleId, deps.sourceId, scope);
    return;
  }
  addSourceToCapsule(
    deps.store,
    deps.capsuleId,
    { id: deps.sourceId, displayName, tags: [], scope },
    deps.auditSink,
  );
}

function runConnectorIndexing(
  deps: ConnectorPodIndexingDeps,
  rootPath: string,
  items: readonly ConnectorSyncContentItem[],
  retainUndiscoveredDocuments: boolean,
  publish: PublishSync,
): Promise<ConnectorSyncApplyResult> {
  const readsNoSource = items.length === 0;
  const workspaceFs = createManualPageWorkspaceFs(rootPath, itemsToPages(items));
  const events = runIndexingJob({
    capsuleId: deps.capsuleId,
    sourceIds: [deps.sourceId],
    parserRegistry: deps.parserRegistry,
    workspaceFs,
    embeddingAdapter: deps.embeddingAdapter,
    store: deps.store,
    searchModel: deps.searchModel,
    ...(deps.replacementIdentity === undefined
      ? {}
      : { replacementIdentity: deps.replacementIdentity }),
    ...(readsNoSource ? { readsNoSource: true } : {}),
    ...(retainUndiscoveredDocuments ? { retainUndiscoveredDocuments: true } : {}),
    ...givenRunPorts(deps),
  });
  return drainIndexingRun(events, deps.onIndexEvent, publish);
}

// Citations surface `documents.safe_display_name`; discovery derives it from the mount-path
// basename (`98311.html`), so after indexing every synced document is renamed to its provider
// page title (evidence-safe titles only — an unsafe title keeps the neutral basename). Document
// ids are minted from the SCOPE-RELATIVE path, exactly as discovery does (`documentIdFor`). A run
// that did not keep a page's new text left the stored document on its earlier version, so a title
// is written only where the stored content is the content it came with.
function applyDocumentTitles(
  deps: ConnectorPodDeps,
  items: readonly ConnectorSyncContentItem[],
): void {
  const update = deps.store._internal.db.prepare(
    "UPDATE documents SET safe_display_name = :title " +
      "WHERE capsule_id = :capsuleId AND id = :documentId AND content_hash = :contentHash",
  );
  for (const item of items) {
    if (!isKnowledgePodEvidenceSafeText(item.title)) continue;
    const documentId = documentIdFor({
      capsuleId: deps.capsuleId,
      sourceId: deps.sourceId,
      relativePath: item.relativePath,
    });
    const contentHash = createHash("sha256").update(item.bytes).digest("hex");
    update.run({ title: item.title, capsuleId: deps.capsuleId, documentId, contentHash });
  }
}

// A reading can still be published after its outdated fingerprint was dropped. Its canonical
// mount path identifies the same provider item without needing the previous baseline.
function knownConnectorPaths(
  deps: ConnectorPodDeps,
  metadata: ConnectorSourceMetadata,
  prior: ReadonlyMap<string, ConnectorItemFingerprint>,
): ReadonlyMap<string, ReadonlySet<string>> {
  const { store, capsuleId, sourceId } = deps;
  const paths = new Map([...prior].map(([key, item]) => [key, new Set([item.relativePath])]));
  const prefix = metadata.provider === "jira" ? "issues/" : "pages/";
  for (const { document_path: path } of listPersistedDocumentsForSource(
    store._internal.db,
    capsuleId,
    sourceId,
  )) {
    if (!path.startsWith(prefix) || !path.endsWith(".html")) continue;
    const id = path.slice(prefix.length, -".html".length);
    if (!isSafeAtlassianItemId(id)) continue;
    const key = `${metadata.provider}:${metadata.connectorId}:${id}`;
    const owned = paths.get(key) ?? new Set<string>();
    owned.add(atlassianSyncItemPath(metadata.provider, id));
    paths.set(key, owned);
  }
  return paths;
}

function withdrawCompletedEnumeration(
  deps: ConnectorPodDeps,
  metadata: ConnectorSourceMetadata,
  input: ConnectorSyncEnumeration,
): { readonly removed: number; readonly changed: boolean } {
  const { store, capsuleId, sourceId } = deps;
  const present = new Set([
    ...input.enumeratedItemKeys,
    ...(input.carriedItemKeys ?? []),
    ...input.failedItemKeys,
    ...input.deniedItemKeys,
  ]);
  const prior = readConnectorItemFingerprints(store, capsuleId, sourceId);
  const paths = knownConnectorPaths(deps, metadata, prior);
  const absent = [...paths.keys()].filter((key) => !present.has(key));
  const withdrawn = [...new Set([...absent, ...input.deniedItemKeys])].filter((key) =>
    paths.has(key),
  );
  const db = store._internal.db;
  for (const key of withdrawn) {
    for (const relativePath of paths.get(key) ?? []) {
      deleteDocumentRow(db, capsuleId, documentIdFor({ capsuleId, sourceId, relativePath }));
    }
  }
  deleteConnectorItemFingerprints(store, capsuleId, sourceId, withdrawn);
  return { removed: absent.length, changed: withdrawn.length > 0 };
}

// A document that failed to (re-)index keeps NO baseline entry: otherwise a later sync would see
// its unindexed content as "unchanged" and never retry it (mirrors `publishIndexedManualPages` in
// manual-pod-refresh.ts). Indexing events report the same scope-relative path the items carry.
function baselineFingerprints(
  fingerprints: readonly ConnectorItemFingerprint[],
  failedRelativePaths: ReadonlySet<string>,
): readonly ConnectorItemFingerprint[] {
  if (failedRelativePaths.size === 0) return fingerprints;
  return fingerprints.filter((item) => !failedRelativePaths.has(item.relativePath));
}

// The items whose document holds no index: it waits to be read, or a model move left it out.
function unreadItems(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  sourceId: KnowledgeSourceId,
  items: readonly ConnectorItemFingerprint[],
): readonly ConnectorItemFingerprint[] {
  const rows = store._internal.db
    .prepare("SELECT id FROM documents WHERE capsule_id = :c AND status IN ('pending', 'failed')")
    .all({ c: String(capsuleId) }) as unknown as readonly { readonly id: string }[];
  if (rows.length === 0) return [];
  const unread = new Set(rows.map((row) => row.id));
  return items.filter((item) =>
    unread.has(String(documentIdFor({ capsuleId, sourceId, relativePath: item.relativePath }))),
  );
}

// The items a later sync may carry over without fetching them again. One without an index is not
// among them, however the run that left it so ended.
export function readIndexedConnectorItemKeys(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  sourceId: KnowledgeSourceId,
): readonly string[] {
  const known = [...readConnectorItemFingerprints(store, capsuleId, sourceId).values()];
  const unread = new Set(
    unreadItems(store, capsuleId, sourceId, known).map((item) => item.itemKey),
  );
  return known.filter((item) => !unread.has(item.itemKey)).map((item) => item.itemKey);
}

interface AppliedChangeInputs {
  readonly prior: ReadonlyMap<string, ConnectorItemFingerprint>;
  readonly fingerprints: readonly ConnectorItemFingerprint[];
  readonly removedItems: number;
  readonly input: ConnectorSyncRunInput;
  readonly indexing: IndexingResult | undefined;
  // Items a model move left without an index. The pod does not answer from them.
  readonly unreadItems: number;
}

function appliedOutcome(changes: AppliedChangeInputs): AtlassianSyncTerminalStatus {
  if (changes.indexing?.status === "cancelled") return "cancelled";
  // A run that fetched items has to have indexed them; a run that only moved the model has to have
  // moved it.
  const ran = changes.input.items.length > 0 || changes.indexing !== undefined;
  if (ran && changes.indexing?.status !== "succeeded") return "failed";
  const counts = appliedCounts(changes);
  return counts.failedItems > 0 || counts.deniedItems > 0 ? "partial" : "succeeded";
}

function appliedCounts(changes: AppliedChangeInputs): AtlassianSyncChangeCounts {
  const priorByKey = new Map<string, string>();
  for (const [key, item] of changes.prior) priorByKey.set(key, item.contentFingerprint);
  const nextByKey = new Map<string, string>();
  for (const item of changes.fingerprints) nextByKey.set(item.itemKey, item.contentFingerprint);
  // Shared diff engine, moves off (stable provider ids). Removals deliberately come from the
  // enumeration comparison, not the raw set difference, so failed/denied items never read as
  // removed.
  const delta = diffFingerprintSets(priorByKey, nextByKey, { detectMoves: false });
  const indexingFailures = changes.indexing?.failedDocuments ?? 0;
  const keptUnfetched = changes.input.failedItemKeys.filter((key) => nextByKey.has(key)).length;
  return {
    addedItems: delta.added,
    changedItems: delta.changed,
    removedItems: changes.removedItems,
    unchangedItems: Math.max(0, delta.unchanged - changes.unreadItems - keptUnfetched),
    failedItems: changes.input.failedItemKeys.length + indexingFailures + changes.unreadItems,
    deniedItems: changes.input.deniedItemKeys.length,
  };
}

function zeroedCounts(counts: AtlassianSyncChangeCounts): AtlassianSyncChangeCounts {
  return {
    addedItems: 0,
    changedItems: 0,
    removedItems: 0,
    unchangedItems: counts.unchangedItems,
    failedItems: counts.failedItems,
    deniedItems: counts.deniedItems,
  };
}

function changeSummaryFor(
  outcome: AtlassianSyncTerminalStatus,
  counts: AtlassianSyncChangeCounts,
  persistedSet: readonly ConnectorItemFingerprint[],
  completedAt: number,
): AtlassianSyncChangeSummary {
  const applied = outcome === "succeeded" || outcome === "partial";
  return {
    schemaVersion: ATLASSIAN_CONNECTOR_SCHEMA_VERSION,
    outcome,
    counts: applied ? counts : zeroedCounts(counts),
    fingerprintSetDigest: computeConnectorRunFingerprint(persistedSet),
    completedAt,
  };
}

function persistTerminalSyncState(
  deps: ConnectorPodDeps,
  runId: string,
  summary: AtlassianSyncChangeSummary,
  failureReason: AtlassianSyncFailureReason | undefined,
  providerWatermark?: string | null,
): void {
  updateConnectorSyncState(deps.store, deps.capsuleId, deps.sourceId, {
    lastSyncAt: summary.completedAt,
    lastSyncRunId: runId,
    lastSyncStatus: summary.outcome,
    ...(failureReason === undefined ? {} : { lastFailureReason: failureReason }),
    changeSummaryJson: JSON.stringify(summary),
    ...(providerWatermark === undefined ? {} : { providerWatermark }),
  });
}

function appliedFailureReason(
  changes: AppliedChangeInputs,
): AtlassianSyncFailureReason | undefined {
  if (changes.input.deniedItemKeys.length > 0 && changes.input.failedItemKeys.length === 0) {
    return "permission-denied";
  }
  if (changes.input.failedItemKeys.length > 0) return "unavailable";
  if (changes.unreadItems > 0) return "indexing-failed";
  const unindexed = (changes.indexing?.failedDocuments ?? 0) > 0;
  return unindexed || appliedOutcome(changes) === "failed" ? "indexing-failed" : undefined;
}

// Applied-run commit: replace the fingerprints of the readings the index published.
function persistAppliedBaseline(
  deps: ConnectorPodDeps,
  changes: AppliedChangeInputs,
  artifacts: DrainedIndexing,
  runId: string,
): readonly ConnectorItemFingerprint[] {
  settleEmbeddingSpacePin(deps.store, deps.capsuleId, { jobId: runId, logSink: deps.logSink });
  const persistedSet = baselineFingerprints(changes.fingerprints, artifacts.failedRelativePaths);
  replaceConnectorItemFingerprints(deps.store, deps.capsuleId, deps.sourceId, persistedSet, runId);
  return persistedSet;
}

// Commits a sync while no other run writes the pod; without an indexing job there is no result.
type PublishSync = (artifacts: DrainedIndexing) => ConnectorSyncApplyResult;

async function indexAppliedItems(
  deps: ConnectorPodIndexingDeps,
  metadata: ConnectorSourceMetadata,
  input: ConnectorSyncRunInput,
  runId: string,
  publish: PublishSync,
): Promise<ConnectorSyncApplyResult> {
  const { items } = input;
  const rootPath = `${CONNECTOR_VIRTUAL_ROOT_PREFIX}/${deps.capsuleId}`;
  if (items.length === 0) return moveModelWithNothingToRead(deps, rootPath, runId, publish);
  const scope = htmlManualReachableFilesScope(
    rootPath,
    items.map((item) => item.relativePath),
  );
  if (scope === null) {
    throw new KnowledgeStoreError("connector sync produced an unsafe indexing scope");
  }
  ensureConnectorSourceAttached(deps, connectorSourceDisplayName(metadata), scope);
  const partialDiscovery = isCarriedRun(input) || input.failedItemKeys.length > 0;
  return runConnectorIndexing(deps, rootPath, items, partialDiscovery, publish);
}

// A sync that fetched nothing still moves a pod left on an older search model: its stored text is
// all the new vectors need. A pod without a source has no vectors to move. A sync that starts no run
// still removes documents, so it waits until no other run writes the pod.
async function moveModelWithNothingToRead(
  deps: ConnectorPodIndexingDeps,
  rootPath: string,
  runId: string,
  publish: PublishSync,
): Promise<ConnectorSyncApplyResult> {
  if (deps.replacementIdentity === undefined || !connectorSourceIsAttached(deps)) {
    return whenNoRunWritesPod({ ...deps, runId }, deps.signal, () =>
      publish({ result: undefined, failedRelativePaths: new Set() }),
    );
  }
  return runConnectorIndexing(deps, rootPath, [], true, publish);
}

function isCarriedRun(input: ConnectorSyncRunInput): boolean {
  return (input.carriedItemKeys ?? []).length > 0;
}

function connectorSourceDisplayName(metadata: ConnectorSourceMetadata): string {
  return `${metadata.provider}:${metadata.connectorId}`;
}

// Apply one applicable sync run to the pod: index fetched items incrementally (unchanged
// documents skip re-embedding via the orchestrator's fast path), prune enumeration-confirmed
// removals, advance the fingerprint baseline on a clean index, and persist the redacted change
// summary. Returns the terminal change summary plus the refreshed pod summary.
// Carried entries join the run's fingerprint view (diffing as unchanged and surviving into the
// replaced set), and carried keys are enumeration-confirmed for removal detection.
function unreadItemCount(
  deps: ConnectorPodIndexingDeps,
  fingerprints: readonly ConnectorItemFingerprint[],
  artifacts: DrainedIndexing,
): number {
  if (deps.replacementIdentity === undefined || artifacts.result?.status !== "succeeded") {
    return 0;
  }
  const indexed = baselineFingerprints(fingerprints, artifacts.failedRelativePaths);
  return unreadItems(deps.store, deps.capsuleId, deps.sourceId, indexed).length;
}

function buildAppliedChanges(
  deps: ConnectorPodIndexingDeps,
  prior: ReadonlyMap<string, ConnectorItemFingerprint>,
  input: ConnectorSyncRunInput,
  artifacts: DrainedIndexing,
  removedItems: number,
): AppliedChangeInputs {
  const carriedItemKeys = input.carriedItemKeys ?? [];
  const denied = new Set(input.deniedItemKeys);
  const failed = new Set(input.failedItemKeys);
  const unfetched = new Set([...carriedItemKeys, ...input.failedItemKeys]);
  const fingerprints = [
    ...itemFingerprints(input.items),
    ...carriedFingerprintsFrom(
      prior,
      [...unfetched].filter((key) => !denied.has(key)),
    ),
  ];
  return {
    prior,
    fingerprints,
    unreadItems: unreadItemCount(
      deps,
      fingerprints.filter((item) => !failed.has(item.itemKey)),
      artifacts,
    ),
    removedItems,
    input,
    indexing: artifacts.result,
  };
}

// A run that started no indexing job has nothing else that would see the caller's abort.
function syncOutcome(
  signal: AbortSignal | undefined,
  changes: AppliedChangeInputs,
): AtlassianSyncTerminalStatus {
  const stopped = changes.indexing === undefined && signal?.aborted === true;
  return stopped ? "cancelled" : appliedOutcome(changes);
}

export async function applyConnectorSyncRun(
  deps: ConnectorPodIndexingDeps,
  input: ConnectorSyncRunInput,
): Promise<ConnectorSyncApplyResult> {
  return inPodRefreshTurn({ ...deps, runId: input.runId }, () =>
    applyConnectorSyncRunInTurn(deps, input),
  );
}

async function applyConnectorSyncRunInTurn(
  deps: ConnectorPodIndexingDeps,
  input: ConnectorSyncRunInput,
): Promise<ConnectorSyncApplyResult> {
  const metadata = requireConnectorSourceMetadata(deps.store, deps.capsuleId, deps.sourceId);
  const runId = input.runId ?? deps.idSource?.() ?? randomUUID();
  const denied = new Set(input.deniedItemKeys);
  const admitted = { ...input, items: input.items.filter((item) => !denied.has(item.itemKey)) };
  const removedItems = await withdrawConfirmedConnectorItems(deps, runId, input, deps.signal);
  return indexAppliedItems(deps, metadata, admitted, runId, (artifacts) =>
    publishSyncRun(deps, admitted, runId, artifacts, removedItems),
  );
}

/** Takes only a completed provider enumeration, including the carried and unread keys. */
export async function withdrawConfirmedConnectorItems(
  deps: ConnectorPodDeps,
  runId: string,
  input: ConnectorSyncEnumeration,
  signal?: AbortSignal,
): Promise<number> {
  return whenNoRunWritesPod({ ...deps, runId }, signal, () => {
    if (signal?.aborted) return 0;
    const { store, capsuleId, sourceId } = deps;
    const metadata = requireConnectorSourceMetadata(store, capsuleId, sourceId);
    const result = inTransaction(store._internal.db, () =>
      withdrawCompletedEnumeration(deps, metadata, input),
    );
    if (result.changed) finalizeAppliedLifecycle(deps, runId, true, 0);
    return result.removed;
  });
}

function publishSyncRun(
  deps: ConnectorPodIndexingDeps,
  input: ConnectorSyncRunInput,
  runId: string,
  artifacts: DrainedIndexing,
  removedItems: number,
): ConnectorSyncApplyResult {
  // A refresh without its own indexing run can wait after the first approval check.
  requireConnectorSourceMetadata(deps.store, deps.capsuleId, deps.sourceId);
  applyDocumentTitles(deps, input.items);
  const prior = readConnectorItemFingerprints(deps.store, deps.capsuleId, deps.sourceId);
  const changes = buildAppliedChanges(deps, prior, input, artifacts, removedItems);
  const outcome = syncOutcome(deps.signal, changes);
  const applied = outcome === "succeeded" || outcome === "partial";
  const persistedSet: readonly ConnectorItemFingerprint[] = applied
    ? persistAppliedBaseline(deps, changes, artifacts, runId)
    : [...prior.values()];
  const summary = changeSummaryFor(
    outcome,
    appliedCounts(changes),
    persistedSet,
    (deps.now ?? deps.store._internal.now)(),
  );
  persistTerminalSyncState(
    deps,
    runId,
    summary,
    appliedFailureReason(changes),
    appliedWatermark(changes, outcome),
  );
  finalizeAppliedLifecycle(deps, runId, applied, input.items.length);
  return {
    changeSummary: summary,
    ...(artifacts.result === undefined ? {} : { indexing: artifacts.result }),
    summary: buildConnectorPodSummary(deps.store, deps.capsuleId),
  };
}

function appliedWatermark(
  changes: AppliedChangeInputs,
  outcome: AtlassianSyncTerminalStatus,
): string | null | undefined {
  const { input, prior } = changes;
  // Previously indexed items with a failed fetch lose their incremental cutoff. Items without a
  // baseline are already fetched on the next sync by the provider's known-item check.
  if (outcome === "cancelled") return undefined;
  if (input.failedItemKeys.some((key) => prior.has(key))) return null;
  return outcome === "failed" ? undefined : input.providerWatermark;
}

// Every applied run settles the pod's state last. One with zero fetched items never ran the indexing
// job (which is what normally advances the capsule out of draft). After one that did, the baseline
// commit has pruned items the job still counted, possibly the last one with an index.
//
// KEIKO-0197: gate the itemCount === 0 → 'ready' promotion on an attached source. A run without
// items attaches none itself, so an attached one is from before the run. Without that guard, a
// bare-shell pod whose upstream is genuinely empty on its very first sync (empty Confluence space,
// unmatched Jira JQL) would be promoted to 'ready' with zero attached capsule_sources rows —
// mirroring manual-pod.ts's attachManualSource behaviour of leaving an empty crawl in 'draft'.
//
// A run that fetched nothing read nothing either, so it makes no pod ready that has nothing to
// answer from (`settledPodState`).
function finalizeAppliedLifecycle(
  deps: ConnectorPodDeps,
  runId: string,
  applied: boolean,
  itemCount: number,
): void {
  if (!applied) return;
  const readNothing = itemCount === 0;
  if (readNothing && !connectorSourceIsAttached(deps)) return;
  const before = getCapsule(deps.store, deps.capsuleId)?.lifecycleState;
  if (before === undefined) return;
  const podState = settledPodState(deps.store._internal.db, deps.capsuleId, {
    before,
    readNothing,
    requireVectors: true,
  });
  updateCapsuleState(deps.store, deps.capsuleId, podState);
  if (podState === before) return;
  emitIndexingActivity(deps.logSink, {
    op: "indexing.pod.state-settled",
    context: {
      jobId: knowledgeLogCorrelationId(runId),
      capsuleIdDigest: logDigest(String(deps.capsuleId)),
    },
    podState,
  });
}

// ─── Unapplied run bookkeeping ─────────────────────────────────────────────────
export interface UnappliedConnectorSyncRunInput {
  readonly runId?: string | undefined;
  readonly outcome: Extract<AtlassianSyncTerminalStatus, "partial" | "failed" | "cancelled">;
  readonly failureReason?: AtlassianSyncFailureReason | undefined;
}

function failedSyncKeepsReadiness(reason: AtlassianSyncFailureReason | undefined): boolean {
  // The provider also reports inaccessible enumerations as unavailable. Only a known temporary
  // stop or an indexing failure leaves the prior readiness in place.
  return reason === "indexing-failed" || reason === "rate-limited" || reason === "timeout";
}

// Records the terminal state without publishing new content or a replacement baseline. A timeout
// or rate limit leaves readiness intact. An unresolved enumeration blocks answers until a
// successful sync (ADR-0128 D5).
export function recordUnappliedConnectorSyncRun(
  deps: ConnectorPodDeps,
  input: UnappliedConnectorSyncRunInput,
): ConnectorSyncApplyResult {
  requireConnectorSourceMetadata(deps.store, deps.capsuleId, deps.sourceId);
  const prior = readConnectorItemFingerprints(deps.store, deps.capsuleId, deps.sourceId);
  const runId = input.runId ?? deps.idSource?.() ?? randomUUID();
  const counts: AtlassianSyncChangeCounts = {
    addedItems: 0,
    changedItems: 0,
    removedItems: 0,
    unchangedItems: 0,
    failedItems: 0,
    deniedItems: 0,
  };
  const summary = changeSummaryFor(
    input.outcome,
    counts,
    [...prior.values()],
    (deps.now ?? deps.store._internal.now)(),
  );
  persistTerminalSyncState(deps, runId, summary, input.failureReason);
  if (input.outcome === "failed" && !failedSyncKeepsReadiness(input.failureReason)) {
    updateCapsuleState(deps.store, deps.capsuleId, "error");
  }
  return { changeSummary: summary, summary: buildConnectorPodSummary(deps.store, deps.capsuleId) };
}
