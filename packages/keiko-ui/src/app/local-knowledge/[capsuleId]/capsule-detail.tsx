"use client";

// Issue #198 — Capsule detail Client Component, the Knowledge Pod page
// (design-system/knowledge-pods.html#pod): a header (mark, name, state, Use in chat, Delete, ⋯),
// the amber partly-read hint, the Documents section with its one Add documents step, and every
// expert section inside one Technical details disclosure, closed by default.
// Parser diagnostics NEVER render raw extracted text — only severity/code/message/page_number.
// State is split into capsule-detail-state.ts to keep each file under 400 LOC.

import { FileTypeIcon } from "../../components/desktop/files/FileTypeIcon";
import { useLocale } from "@/lib/i18n";
import {
  LOCAL_KNOWLEDGE_MAX_FILE_BYTES,
  LOCAL_KNOWLEDGE_PARSER_TIMEOUT_MS,
} from "@/lib/local-knowledge-limits";
import {
  useContext,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { useRouter, useSearchParams } from "next/navigation";
import type {
  CapsuleLargeDocumentHealth,
  CapsuleHealth,
  CoverageQuality,
  ExtractionPhase,
  CapsuleLifecycleState,
  KnowledgeCapsuleId,
  LargeDocumentJobProgress,
  ParserDiagnostic,
  IndexingJobRecord,
  ParserDiagnosticSeverity,
  CapsuleContextualRetrievalSettings,
} from "@oscharko-dev/keiko-contracts";
import { INDEXING_EMBEDDING_STOPPED_ERROR_CODES } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-records";
import { isTerminalExtractionPhase } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document";
import { parseHtmlManualSourceTagMetadata } from "@oscharko-dev/keiko-contracts/runtime/html-manual-source";
import {
  DERIVED_SOURCE_DISPLAY_NAME_FALLBACK,
  derivedSourceNameShape,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-pods";
import type {
  CapsuleDetail as CapsuleDetailData,
  CapsuleActionResponse,
  SourceIndexStats,
} from "@/lib/local-knowledge-api";
import {
  resumeCapsuleLargeDocuments,
  updateCapsuleContextualRetrieval,
} from "@/lib/local-knowledge-api";
import {
  formatBytes,
  formatDurationCompact as formatDuration,
  toSafeIsoString,
  formatMediumDateTime,
} from "@/lib/format";
import {
  unsupportedGuidanceText,
  useLocalKnowledgeTranslate as useTranslate,
  type I18nTranslate,
  type LocalKnowledgeMessageKey,
} from "../local-knowledge-i18n";
import {
  failureCause,
  searchModelBeingChanged,
  shownLifecycleState,
  badgeState,
  type RunNamedState,
  type FailureCause,
} from "../failure-cause";
import {
  compatibilityReasonLabel,
  compatibilityReasonText,
  contextualSourceText,
  contextualStatusText,
  runErrorText,
  staleReasonTexts,
} from "../run-reason-text";
import Link from "next/link";
import { STATUS_LABEL_KEYS } from "../connector-graph-types";
import { useResumeAction } from "./use-resume-action";
import { useCapsuleDetail, type CapsuleDetailState } from "./capsule-detail-state";
import {
  CapsuleActions,
  type CapsuleActionsParts,
  type CapsuleActionsProps,
} from "./capsule-actions";
import { Icons } from "../../components/desktop/Icons";
import { podKeepsAnswering } from "../pod-run-model";
import { LevelGlyph, type MessageLevel } from "../level-glyph";
import { PodErrorNotice } from "../pod-error-notice";
import { PodMark } from "../pod-icon";
import { PodStateLabel, podRowStyles } from "../pod-row";
import {
  podState,
  runWasInterrupted,
  type PodRowState,
  type PodStateInput,
} from "../pod-row-state";
import { HtmlManualPodRefresh } from "../html-manual-pod-refresh";
import {
  ActionsMenu,
  type ActionsMenuItem,
} from "@/app/components/desktop/widgets/shared/ActionsMenu";
import { useFocusFallback } from "@/app/components/desktop/useFocusFallback";
import { Button, ghostLinkProps } from "@/app/components/desktop/widgets/shared/Button";
import {
  WorkspaceStorageScopeContext,
  workspaceStorageKey,
} from "@/app/components/desktop/hooks/workspace-storage";
import { InlineMessage } from "@/app/components/desktop/widgets/shared/InlineMessage";
import { DisconnectConfirmDialog } from "../disconnect-dialog";
import { useSourceRemoval } from "./use-source-removal";
import { CapsuleRename } from "./capsule-rename";
import { processedAtText } from "../processed-at";
import { SourceRebindControl } from "./source-rebind-control";
import detailStyles from "../capsule-detail.module.css";
import { Explainable } from "../detail-help";
import { oneOr } from "../counted-key";

// PascalCase names for the shared glyphs used as JSX components here.
const { chevronR: ChevronRIcon } = Icons;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Issue #2063 — a capsule is an HTML manual pod when it carries the html-manual source-kind tag; its
// single source id drives the live refresh control. Returns undefined for non-manual pods.
function htmlManualSourceIdOf(
  tags: readonly string[],
  sources: readonly SourceIndexStats[],
): string | undefined {
  const isManual = parseHtmlManualSourceTagMetadata(tags).sourceKind !== undefined;
  return isManual ? sources[0]?.sourceId : undefined;
}

function renderHtmlManualRefresh(
  capsuleId: KnowledgeCapsuleId,
  data: CapsuleDetailData,
  reload: () => void,
): ReactNode {
  const sourceId = htmlManualSourceIdOf(data.capsule.tags, data.sources);
  return sourceId === undefined ? null : (
    <HtmlManualPodRefresh capsuleId={capsuleId} sourceId={sourceId} onRefreshComplete={reload} />
  );
}

function formatPercent(value: number): string {
  if (!Number.isFinite(value)) return "0%";
  return `${Math.round(Math.max(0, Math.min(1, value)) * 100).toString()}%`;
}

/** The folder a person recognises: its parent and its name ("Fachunterlagen › Kreditrichtlinien"). */
function folderLabel(path: string): string {
  const segments = path.split(/[\\/]+/u).filter((segment) => segment !== "");
  return segments.length === 0 ? path : segments.slice(-2).join(" › ");
}

/**
 * Where a source's documents are: the short folder label for the card, the full path for its
 * tooltip only. Paths are never translated.
 */
function scopeLocation(
  scope: SourceIndexStats["scope"],
  t: I18nTranslate,
): { readonly short: string; readonly full: string } {
  if (scope.kind === "folder") return { short: folderLabel(scope.rootPath), full: scope.rootPath };
  if (scope.kind === "repository") {
    return { short: folderLabel(scope.repositoryRoot), full: scope.repositoryRoot };
  }
  const key =
    scope.files.length === 1
      ? "localKnowledge.detail.sources.selectedFiles.one"
      : "localKnowledge.detail.sources.selectedFiles.many";
  const count = scope.files.length;
  return {
    short: t(key, { root: folderLabel(scope.rootPath), count }),
    full: t(key, { root: scope.rootPath, count }),
  };
}

const SOURCE_KIND_LABEL = {
  folder: "localKnowledge.detail.sources.kind.folder",
  files: "localKnowledge.detail.sources.kind.files",
  repository: "localKnowledge.detail.sources.kind.repository",
} as const;

function sourceTotal(src: SourceIndexStats): number {
  return src.indexedCount + src.failedCount + src.skippedCount;
}

function latestJob(data: CapsuleDetailData): IndexingJobRecord | undefined {
  return data.indexingJobs[0];
}

function completedDocuments(job: IndexingJobRecord | undefined): number {
  if (job === undefined) return 0;
  return job.processedDocuments + job.failedDocuments + job.skippedDocuments;
}

function indexedDocuments(data: CapsuleDetailData): number {
  return Math.max(
    0,
    data.health.documentCount - data.health.failedDocuments - data.health.skippedDocuments,
  );
}

function progressStyle(value: number): { readonly width: string } {
  return { width: formatPercent(value) };
}

type EmbeddingCompatibility = NonNullable<CapsuleHealth["embeddingCompatibility"]>;
type ContextualRetrievalHealth = NonNullable<CapsuleHealth["contextualRetrieval"]>;

function formatEmbeddingIdentity(identity: CapsuleHealth["embeddingIdentity"]): string {
  return `${identity.provider} / ${identity.modelId} (${identity.vectorDimensions.toString()}d, ${identity.vectorMetric})`;
}

function compatibilityStatus(data: CapsuleDetailData): EmbeddingCompatibility["status"] {
  return (
    data.health.embeddingCompatibility?.status ??
    (data.health.vectorCompatible ? "compatible" : "incompatible")
  );
}

type StatusTone = "ok" | "warn" | "danger";

function compatibilityTone(status: EmbeddingCompatibility["status"]): "ok" | "warn" {
  // An earlier or missing search model waits for the person; nothing failed.
  return status === "compatible" ? "ok" : "warn";
}

function compatibilityNoticeTitle(
  status: EmbeddingCompatibility["status"],
  t: I18nTranslate,
): string {
  if (status === "compatible") return t("localKnowledge.detail.compatibility.notice.ready");
  // No search model is active: a setup state with its next step, not a warning.
  if (status === "unknown") return t("localKnowledge.searchModel.title");
  return t("localKnowledge.guidance.label.embeddingMismatch");
}

function compatibilityLabel(status: EmbeddingCompatibility["status"], t: I18nTranslate): string {
  if (status === "compatible") return t("localKnowledge.detail.compatibility.compatible");
  if (status === "unknown") return t("localKnowledge.detail.compatibility.unknown");
  return t("localKnowledge.detail.compatibility.incompatible");
}

function overviewVectorCompatibleLabel(
  status: EmbeddingCompatibility["status"],
  t: I18nTranslate,
): string {
  if (status === "compatible") return t("localKnowledge.detail.compatibility.compatible");
  if (status === "unknown") return t("localKnowledge.detail.overview.vectorUnknown");
  return t("localKnowledge.detail.overview.vectorIncompatible");
}

type ContextualTone = "neutral" | "ok" | "warn" | "danger";

function contextualTone(status: ContextualRetrievalHealth["status"] | undefined): ContextualTone {
  if (status === "ready") return "ok";
  // Unavailable is a setup state: nothing failed, so its card stays calm.
  if (status === "rebuild-required" || status === "degraded") return "warn";
  return "neutral";
}

// Contextual retrieval that is switched off is a fact, one that is blocked waits for the person.
function contextualLevel(status: ContextualRetrievalHealth["status"]): MessageLevel {
  if (status === "ready") return "ok";
  if (status === "disabled") return "info";
  return status === "unavailable" ? "hint" : "warn";
}

function contextualStatusLabel(
  status: ContextualRetrievalHealth["status"] | undefined,
  t: I18nTranslate,
): string {
  if (status === "ready") return t("localKnowledge.detail.context.status.ready");
  if (status === "rebuild-required") return t("localKnowledge.detail.context.status.rebuild");
  if (status === "degraded") return t("localKnowledge.detail.context.status.degraded");
  if (status === "unavailable") return t("localKnowledge.detail.context.status.unavailable");
  return t("localKnowledge.detail.context.status.disabled");
}

export function staleChunksTone(health: ContextualRetrievalHealth): "ok" | "warn" {
  if (health.rebuildRequired) return "warn";
  if (health.degradedChunkCount > 0) return "warn";
  return "ok";
}

// ---------------------------------------------------------------------------
// SectionHeading
// ---------------------------------------------------------------------------

function SectionHeading({
  children,
  help,
}: {
  readonly children: ReactNode;
  readonly help?: string;
}): ReactNode {
  return (
    <h2 className="lk-section-head">
      {help === undefined ? children : <Explainable description={help}>{children}</Explainable>}
    </h2>
  );
}

const DEFAULT_VISIBLE_ROWS = 25;

function useVisibleRows(total: number): {
  readonly visibleCount: number;
  readonly showAll: boolean;
  readonly setShowAll: (value: boolean) => void;
} {
  const [showAll, setShowAll] = useState(false);
  return {
    visibleCount: showAll ? total : Math.min(DEFAULT_VISIBLE_ROWS, total),
    showAll,
    setShowAll,
  };
}

function MoreRowsButton({
  hiddenCount,
  showAll,
  onToggle,
  noun,
  oneLabel,
  t,
}: {
  readonly hiddenCount: number;
  readonly showAll: boolean;
  readonly onToggle: () => void;
  readonly noun: string;
  /** The whole label for one hidden row: in German it agrees with the noun's gender. */
  readonly oneLabel: LocalKnowledgeMessageKey;
  readonly t: I18nTranslate;
}): ReactNode {
  if (!showAll && hiddenCount <= 0) return null;
  const showMore =
    hiddenCount === 1
      ? t(oneLabel)
      : t("localKnowledge.detail.rows.showMore", { count: hiddenCount, noun });
  return (
    <Button type="button" variant="ghost" onClick={onToggle}>
      {showAll ? t("localKnowledge.detail.rows.showFewer", { noun }) : showMore}
    </Button>
  );
}

// ---------------------------------------------------------------------------
// IndexingStatusSection
// ---------------------------------------------------------------------------

function MetricCard({
  label,
  value,
  meta,
  help,
  tone = "neutral",
}: {
  readonly label: string;
  readonly value: ReactNode;
  readonly meta: ReactNode;
  readonly help?: string;
  readonly tone?: ContextualTone;
}): ReactNode {
  const card = (
    <div className="lkd-metric-card" data-tone={tone}>
      <span className="lkd-metric-label">{label}</span>
      <strong className="lkd-metric-value">{value}</strong>
      <span className="lkd-metric-meta">{meta}</span>
    </div>
  );
  if (help === undefined) return card;
  return (
    <Explainable as="div" block={true} description={help}>
      {card}
    </Explainable>
  );
}

function ProgressBar({
  value,
  label,
  tone = "ok",
}: {
  readonly value: number;
  readonly label: string;
  readonly tone?: StatusTone;
}): ReactNode {
  return (
    <div className="lkd-progress" role="img" aria-label={`${label}: ${formatPercent(value)}`}>
      <span className="lkd-progress-fill" data-tone={tone} style={progressStyle(value)} />
    </div>
  );
}

function ProgressRow({
  label,
  value,
  help,
  tone = "ok",
}: {
  readonly label: string;
  readonly value: number;
  readonly help: string;
  readonly tone?: StatusTone;
}): ReactNode {
  return (
    <Explainable as="div" block={true} description={help}>
      <div className="lkd-status-bar-row">
        <span>{label}</span>
        <ProgressBar value={value} label={label} tone={tone} />
        <span>{formatPercent(value)}</span>
      </div>
    </Explainable>
  );
}

function partialIndexMessage(
  data: CapsuleDetailData,
  job: IndexingJobRecord | undefined,
  t: I18nTranslate,
): string | undefined {
  const missingVectors = data.health.chunkCount - data.health.vectorCount;
  const messages: string[] = [];
  const changed = modelChangedNotice(data, t);
  if (changed !== undefined) messages.push(changed.description);
  if (data.health.failedDocuments > 0 && failedDocumentsCause(data) !== "search-model-changed") {
    messages.push(
      t(
        data.health.failedDocuments === 1
          ? "localKnowledge.detail.index.failedDocuments.one"
          : "localKnowledge.detail.index.failedDocuments.many",
        { count: data.health.failedDocuments },
      ),
    );
  }
  // Circuit-breaker aborts and majority failures are embedding-stopped shapes too: without
  // them here the outage runs — exactly where the "embedding stopped" explanation matters
  // most — fell through to the generic copy. The code list is contract-owned so producer and
  // this consumer cannot drift.
  const embeddingStoppedCodes = new Set<string>(INDEXING_EMBEDDING_STOPPED_ERROR_CODES);
  if (job?.lastError !== undefined && embeddingStoppedCodes.has(job.lastError.code)) {
    messages.push(
      t(oneOr(missingVectors, "localKnowledge.detail.index.embeddingStopped"), {
        message: runErrorText(job.lastError.code, t),
        count: missingVectors,
      }),
    );
  } else if (missingVectors > 0) {
    messages.push(
      t(oneOr(missingVectors, "localKnowledge.detail.index.missingVectors"), {
        count: missingVectors,
      }),
    );
  }
  if (data.health.unsupportedDocuments > 0) {
    messages.push(
      t(
        data.health.unsupportedDocuments === 1
          ? "localKnowledge.detail.index.unsupportedDocuments.one"
          : "localKnowledge.detail.index.unsupportedDocuments",
        {
          count: data.health.unsupportedDocuments,
        },
      ),
    );
  }
  if (messages.length > 0) return messages.join(" ");
  return data.health.chunkCount > 0 ? t("localKnowledge.detail.index.aligned") : undefined;
}

function discoveryProgressRatio(total: number, completed: number): number {
  if (total <= 0) return 0;
  return completed / total;
}

function retrievalCoverageRatio(data: CapsuleDetailData): number {
  if (data.health.chunkCount <= 0) return 0;
  return data.health.vectorCount / data.health.chunkCount;
}

function jobDurationLabel(job: IndexingJobRecord | undefined, t: I18nTranslate): string {
  if (job === undefined) return t("localKnowledge.detail.index.noJobRecorded");
  return formatDuration((job.finishedAt ?? Date.now()) - job.startedAt);
}

function jobElapsedMs(job: IndexingJobRecord | undefined): number {
  if (job === undefined) return 0;
  return Math.max(Date.now() - job.startedAt, 1);
}

function indexEtaMs(job: IndexingJobRecord | undefined, total: number, completed: number): number {
  const elapsedMs = jobElapsedMs(job);
  const docsPerMs = completed > 0 ? completed / elapsedMs : 0;
  if (docsPerMs <= 0) return 0;
  return Math.max(0, total - completed) / docsPerMs;
}

function indexRemainingLabel(
  job: IndexingJobRecord | undefined,
  total: number,
  completed: number,
  t: I18nTranslate,
): string {
  if (job?.status === "running" && total > 0 && completed > 0) {
    return t("localKnowledge.detail.index.eta", {
      duration: formatDuration(indexEtaMs(job, total, completed)),
    });
  }
  return jobDurationLabel(job, t);
}

function indexIssueTone(
  missingVectors: number,
  data: CapsuleDetailData,
  job: IndexingJobRecord | undefined,
): StatusTone {
  if (missingVectors <= 0 && data.health.failedDocuments <= 0) {
    const waits =
      job !== undefined && stoppedByChangedModel(job) && podPageState(data).kind !== "ready";
    return waits ? "warn" : "ok";
  }
  if (job?.lastError !== undefined && failureCause(job.lastError.code) === "document")
    return "danger";
  return "warn";
}

function indexLiveNoteLabel(job: IndexingJobRecord | undefined, t: I18nTranslate): string {
  if (job?.status === "running") return t("localKnowledge.detail.index.updating");
  return t("localKnowledge.detail.index.latestRun");
}

/**
 * The counts under the indexed documents. A document the search model did not take, or that kept its
 * previous text because the model changed, is not processed rather than failed, here as on its source.
 */
function failedSkippedLabel(data: CapsuleDetailData, t: I18nTranslate): string {
  const failed = data.health.failedDocuments;
  const skipped = data.health.skippedDocuments;
  return failed > 0 && failedDocumentsCause(data) !== "document"
    ? t("localKnowledge.detail.index.notProcessedSkipped", { count: failed, skipped })
    : t("localKnowledge.detail.index.failedSkipped", { failed, skipped });
}

// The reasons below the status know lifecycle states only: an interrupted pod reads as one that is
// being processed. A paused pod shows no reasons: the server's are those of the error it recorded.
function staleReasonState(state: CapsuleLifecycleState | RunNamedState): CapsuleLifecycleState {
  if (state === "interrupted") return "indexing";
  return state === "paused" ? "draft" : state;
}

function indexedDocumentsTone(data: CapsuleDetailData): StatusTone {
  if (
    data.health.failedDocuments > 0 &&
    (indexedDocuments(data) > 0 || failedDocumentsCause(data) !== "document")
  ) {
    return "warn";
  }
  if (data.health.failedDocuments > 0) return "danger";
  if (data.health.skippedDocuments > 0) return "warn";
  return "ok";
}

function missingVectorsMetaLabel(missingVectors: number, t: I18nTranslate): string {
  if (missingVectors > 0) {
    return t(oneOr(missingVectors, "localKnowledge.detail.index.chunksMissingVectors"), {
      count: missingVectors,
    });
  }
  return t("localKnowledge.detail.index.allChunksEmbedded");
}

function missingVectorsTone(data: CapsuleDetailData): "ok" | "warn" | "danger" {
  if (data.health.chunkCount <= data.health.vectorCount) return "ok";
  // Passages the search model did not take, or has to read again, are no failure of the pod.
  if (data.health.failedDocuments === 0) return "warn";
  return failedDocumentsCause(data) === "document" ? "danger" : "warn";
}

function latestJobValueLabel(job: IndexingJobRecord | undefined, t: I18nTranslate): string {
  if (job === undefined) return t("localKnowledge.detail.index.notIndexed");
  return jobStatusLabel(job, t);
}

function completedWithFileErrors(job: IndexingJobRecord): boolean {
  return job.status === "succeeded" && job.failedDocuments > 0;
}

function latestJobTone(job: IndexingJobRecord | undefined): "neutral" | "warn" | "danger" {
  if (job?.status === "failed")
    return stoppedByChangedModel(job) || interruptedHistoryJob(job) ? "warn" : "danger";
  if (job?.status === "running") return "warn";
  if (job !== undefined && completedWithFileErrors(job)) return "warn";
  return "neutral";
}

function indexNoticeLevel(
  tone: ReturnType<typeof indexIssueTone>,
  running: boolean,
): "ok" | "info" | "warn" | "danger" {
  if (tone === "ok" || tone === "danger") return tone;
  return running ? "info" : "warn";
}

function IndexNotice({
  level,
  message,
}: {
  readonly level: ReturnType<typeof indexNoticeLevel>;
  readonly message: string;
}): ReactNode {
  const t = useTranslate();
  return (
    <InlineMessage
      role="note"
      tone={level}
      title={t(
        level === "ok"
          ? "localKnowledge.detail.index.notice.complete"
          : "localKnowledge.detail.index.notice.incomplete",
      )}
      body={message}
      icon={<LevelGlyph level={level} />}
    />
  );
}

function IndexingStatusSection({ data }: { readonly data: CapsuleDetailData }): ReactNode {
  const t = useTranslate();
  const job = latestJob(data);
  const total = job?.totalDocuments ?? data.health.documentCount;
  const completed = completedDocuments(job);
  const indexedDocumentCount = indexedDocuments(data);
  const documentProgress = discoveryProgressRatio(total, completed);
  const { chunkCount, vectorCount } = data.health;
  const hasChunks = chunkCount > 0;
  const missingVectors = Math.max(0, chunkCount - vectorCount);
  const vectorTone = missingVectorsTone(data);
  const indexMessage = partialIndexMessage(data, job, t);

  return (
    <section aria-labelledby="lkd-index-status-heading" className="lkd-status-section">
      <div className="lkd-section-title-row">
        <SectionHeading help={t("localKnowledge.detail.help.indexStatus")}>
          <span id="lkd-index-status-heading">{t("localKnowledge.detail.index.title")}</span>
        </SectionHeading>
        <span className="lkd-live-note" aria-live="polite">
          {indexLiveNoteLabel(job, t)}
        </span>
      </div>
      <div className="lkd-metric-grid">
        <MetricCard
          label={t("localKnowledge.detail.index.indexedDocuments")}
          help={t("localKnowledge.detail.help.indexedDocuments")}
          value={`${indexedDocumentCount.toString()} / ${data.health.documentCount.toString()}`}
          meta={failedSkippedLabel(data, t)}
          tone={indexedDocumentsTone(data)}
        />
      </div>
      <div className="lkd-status-bars">
        <ProgressRow
          label={t("localKnowledge.detail.index.discoveryProgress")}
          value={documentProgress}
          help={t("localKnowledge.detail.help.discoveryProgress")}
        />
        {hasChunks ? (
          <ProgressRow
            label={t("localKnowledge.detail.index.retrievalCoverage")}
            value={retrievalCoverageRatio(data)}
            help={t("localKnowledge.detail.help.retrievalCoverage")}
            tone={vectorTone}
          />
        ) : null}
      </div>
      {indexMessage !== undefined ? (
        <Explainable
          as="div"
          block={true}
          description={t("localKnowledge.detail.help.indexMessage")}
        >
          <IndexNotice
            level={indexNoticeLevel(
              indexIssueTone(missingVectors, data, job),
              job?.status === "running",
            )}
            message={indexMessage}
          />
        </Explainable>
      ) : null}
    </section>
  );
}

// ---------------------------------------------------------------------------
// EmbeddingCompatibilitySection
// ---------------------------------------------------------------------------

function EmbeddingCompatibilitySection({ data }: { readonly data: CapsuleDetailData }): ReactNode {
  const t = useTranslate();
  const compatibility = data.health.embeddingCompatibility;
  const status = compatibilityStatus(data);
  const pinnedModel =
    compatibility === undefined
      ? formatEmbeddingIdentity(data.health.embeddingIdentity)
      : `${compatibility.pinnedModelId} (${compatibility.pinnedVectorDimensions.toString()}d, ${compatibility.pinnedVectorMetric})`;
  const pinnedProvider = compatibility?.pinnedProvider ?? data.health.embeddingIdentity.provider;
  const currentModel =
    compatibility?.currentModelId ?? t("localKnowledge.detail.compatibility.notConfigured");
  const currentProvider =
    compatibility?.currentProvider ?? t("localKnowledge.detail.compatibility.noProvider");
  const message = compatibilityMessage(data, t);
  const level = compatibilityLevel(status);

  return (
    <section aria-labelledby="lkd-embedding-compat-heading" className="lkd-status-section">
      <div className="lkd-section-title-row">
        <SectionHeading help={t("localKnowledge.detail.help.embeddingSection")}>
          <span id="lkd-embedding-compat-heading">
            {t("localKnowledge.detail.compatibility.title")}
          </span>
        </SectionHeading>
        <span className="lkd-live-note">{compatibilityLabel(status, t)}</span>
      </div>
      <div className="lkd-metric-grid">
        <MetricCard
          label={t("localKnowledge.detail.compatibility.pinnedModel")}
          help={t("localKnowledge.detail.help.pinnedModel")}
          value={pinnedModel}
          meta={pinnedProvider}
        />
        <MetricCard
          label={t("localKnowledge.detail.compatibility.currentModel")}
          help={t("localKnowledge.detail.help.currentModel")}
          value={currentModel}
          meta={currentProvider}
        />
        <MetricCard
          label={t("localKnowledge.detail.compatibility.metric")}
          help={t("localKnowledge.detail.help.compatibility")}
          value={compatibilityLabel(status, t)}
          meta={compatibilityReasonLabel(compatibility?.reason, t)}
          tone={compatibilityCardTone(status)}
        />
      </div>
      <Explainable
        as="div"
        block={true}
        description={t("localKnowledge.detail.help.embeddingMessage")}
      >
        <InlineMessage
          role="note"
          tone={level}
          title={compatibilityNoticeTitle(status, t)}
          body={message}
          icon={<LevelGlyph level={level} />}
        />
      </Explainable>
    </section>
  );
}

// An unchecked search model is a calm hint, never a warning, on its message and on its card.
function compatibilityLevel(status: EmbeddingCompatibility["status"]): "ok" | "warn" | "hint" {
  return status === "unknown" ? "hint" : compatibilityTone(status);
}

function compatibilityCardTone(
  status: EmbeddingCompatibility["status"],
): "ok" | "warn" | "neutral" {
  return status === "unknown" ? "neutral" : compatibilityTone(status);
}

function compatibilityMessage(data: CapsuleDetailData, t: I18nTranslate): string {
  const compatibility = data.health.embeddingCompatibility;
  if (compatibility !== undefined) return compatibilityReasonText(compatibility.reason, t);
  return data.health.vectorCompatible
    ? t("localKnowledge.detail.compatibility.readyMessage")
    : t("localKnowledge.detail.compatibility.fixGatewayMessage");
}

// ---------------------------------------------------------------------------
// OverviewSection
// ---------------------------------------------------------------------------

function OverviewRow({
  label,
  value,
  help,
}: {
  readonly label: string;
  readonly value: ReactNode;
  readonly help?: string;
}): ReactNode {
  return (
    <div className="lkd-row">
      <dt className="lkd-label">
        {help === undefined ? label : <Explainable description={help}>{label}</Explainable>}
      </dt>
      <dd className="lkd-value">{value}</dd>
    </div>
  );
}

function OverviewSection({ data }: { readonly data: CapsuleDetailData }): ReactNode {
  const locale = useLocale();
  const t = useTranslate();
  const { capsule, health } = data;
  const embId = capsule.embeddingModelIdentity;
  const status = compatibilityStatus(data);
  const shownState = shownLifecycleState({
    lifecycleState: capsule.lifecycleState,
    latestRun: podPageRun(data),
    sourceCount: data.sources.length,
    knowledgePod: { embeddingCompatibilityStatus: health.embeddingCompatibility?.status },
  });

  return (
    <section aria-labelledby="lkd-overview-heading">
      <SectionHeading help={t("localKnowledge.detail.help.overview")}>
        <span id="lkd-overview-heading">{t("localKnowledge.detail.overview.title")}</span>
      </SectionHeading>
      <dl className="lkd-dl">
        <OverviewRow label={t("localKnowledge.detail.overview.name")} value={capsule.displayName} />
        {capsule.description !== undefined ? (
          <OverviewRow
            label={t("localKnowledge.detail.overview.description")}
            value={capsule.description}
          />
        ) : null}
        {capsule.tags.length > 0 ? (
          <OverviewRow
            label={t("localKnowledge.detail.overview.tags")}
            value={
              <ul className="lkd-tags" aria-label={t("localKnowledge.detail.overview.tags")}>
                {capsule.tags.map((tag) => (
                  <li key={tag} className="lkd-tag">
                    {tag}
                  </li>
                ))}
              </ul>
            }
          />
        ) : null}
        <OverviewRow
          label={t("common.status")}
          help={t("localKnowledge.detail.help.overviewStatus")}
          value={
            <output
              className="lk-badge"
              data-state={badgeState(shownState)}
              aria-label={t("localKnowledge.detail.overview.statusAria", {
                status: t(STATUS_LABEL_KEYS[shownState]),
              })}
            >
              {t(STATUS_LABEL_KEYS[shownState])}
            </output>
          }
        />
        <OverviewRow
          label={t("localKnowledge.detail.overview.embeddingModel")}
          help={t("localKnowledge.detail.help.overviewEmbeddingModel")}
          value={formatEmbeddingIdentity(embId)}
        />
        <OverviewRow
          label={t("localKnowledge.detail.overview.storageSize")}
          help={t("localKnowledge.detail.help.overviewStorage")}
          value={formatBytes(health.storageSizeBytes)}
        />
        <OverviewRow
          label={t("localKnowledge.detail.overview.unsupportedDocuments")}
          help={t("localKnowledge.detail.help.overviewUnsupported")}
          value={health.unsupportedDocuments.toString()}
        />
        {health.lastIndexedAt !== undefined ? (
          <OverviewRow
            label={t("localKnowledge.detail.overview.lastIndexed")}
            help={t("localKnowledge.detail.help.overviewLastIndexed")}
            value={formatMediumDateTime(health.lastIndexedAt, locale)}
          />
        ) : null}
        <OverviewRow
          label={t("localKnowledge.detail.overview.vectorCompatible")}
          help={t("localKnowledge.detail.help.overviewVectorCompatible")}
          value={overviewVectorCompatibleLabel(status, t)}
        />
        {health.staleReasons.length > 0 && shownState !== "paused" ? (
          <OverviewRow
            label={t("localKnowledge.detail.overview.staleReasons")}
            help={t("localKnowledge.detail.help.overviewStaleReasons")}
            value={
              <ul
                className="lkd-stale-reasons"
                aria-label={t("localKnowledge.detail.overview.staleReasons")}
              >
                {staleReasonTexts(
                  { ...health, lifecycleState: staleReasonState(shownState) },
                  t,
                ).map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
            }
          />
        ) : null}
        {health.unsupportedGuidanceCodes.length > 0 ? (
          <OverviewRow
            label={t("localKnowledge.detail.overview.nextSteps")}
            help={t("localKnowledge.detail.help.overviewNextSteps")}
            value={
              <ul
                className="lkd-stale-reasons"
                aria-label={t("localKnowledge.detail.overview.unsupportedGuidance")}
              >
                {/* The server sends reason codes; the operator reads them in their own locale. */}
                {health.unsupportedGuidanceCodes.map((code) => (
                  <li key={code}>{unsupportedGuidanceText(code, t)}</li>
                ))}
              </ul>
            }
          />
        ) : null}
      </dl>
    </section>
  );
}

// ---------------------------------------------------------------------------
// ContextualRetrievalSection
// ---------------------------------------------------------------------------

interface ContextualRetrievalSectionProps {
  readonly data: CapsuleDetailData;
  readonly beginReplacement: CapsuleDetailState["beginReplacement"];
  readonly updateImpl: typeof updateCapsuleContextualRetrieval | undefined;
}

function positiveIntOrUndefined(value: string): number | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function settingInputValue(value: number | undefined): string {
  return value === undefined ? "" : value.toString();
}

/**
 * What contextual retrieval does right now. It is a live region only while a rebuild is required,
 * so routine health text is never announced.
 */
function ContextualHealthCallout({
  status,
  live,
}: {
  readonly status: ContextualRetrievalHealth["status"];
  readonly live: boolean;
}): ReactNode {
  const t = useTranslate();
  const level = contextualLevel(status);
  const sentence = contextualStatusText(status, t);
  const asks = level === "warn" || level === "hint";
  // A state that asks nothing is its one sentence; one that waits for the person says so first.
  return (
    <InlineMessage
      role={live ? "status" : "note"}
      tone={level}
      title={asks ? t("localKnowledge.detail.context.attention") : sentence}
      body={asks ? sentence : undefined}
      icon={<LevelGlyph level={level} />}
    />
  );
}

function ContextualRetrievalSection({
  data,
  beginReplacement,
  updateImpl = updateCapsuleContextualRetrieval,
}: ContextualRetrievalSectionProps): ReactNode {
  const t = useTranslate();
  const settings = data.capsule.contextualRetrieval;
  const health = data.health.contextualRetrieval;
  const [enabled, setEnabled] = useState(settings?.enabled ?? false);
  const [modelId, setModelId] = useState(settings?.modelId ?? "");
  const [strict, setStrict] = useState(settings?.strict ?? false);
  const [maxContextChars, setMaxContextChars] = useState(
    settingInputValue(settings?.maxContextChars),
  );
  const [documentContextMaxChars, setDocumentContextMaxChars] = useState(
    settingInputValue(settings?.documentContextMaxChars),
  );
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setEnabled(settings?.enabled ?? false);
    setModelId(settings?.modelId ?? "");
    setStrict(settings?.strict ?? false);
    setMaxContextChars(settingInputValue(settings?.maxContextChars));
    setDocumentContextMaxChars(settingInputValue(settings?.documentContextMaxChars));
  }, [settings]);

  async function handleSave(): Promise<void> {
    const parsedMaxContextChars = positiveIntOrUndefined(maxContextChars);
    const parsedDocumentContextMaxChars = positiveIntOrUndefined(documentContextMaxChars);
    const next: CapsuleContextualRetrievalSettings = {
      enabled,
      ...(modelId.trim().length > 0 ? { modelId: modelId.trim() } : {}),
      strict,
      ...(parsedMaxContextChars !== undefined ? { maxContextChars: parsedMaxContextChars } : {}),
      ...(parsedDocumentContextMaxChars !== undefined
        ? { documentContextMaxChars: parsedDocumentContextMaxChars }
        : {}),
    };
    const finishReplacement = beginReplacement();
    setBusy(true);
    setMessage(null);
    setError(null);
    try {
      const updated = await updateImpl(data.capsule.id, next);
      if (finishReplacement(updated)) setMessage(t("localKnowledge.detail.context.saved"));
    } catch (cause) {
      if (finishReplacement(null)) {
        setError(
          cause instanceof Error ? cause.message : t("localKnowledge.detail.context.saveFailed"),
        );
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="lkd-contextual-retrieval-heading" className="lkd-status-section">
      <div className="lkd-section-title-row">
        <SectionHeading help={t("localKnowledge.detail.help.contextualRetrieval")}>
          <span id="lkd-contextual-retrieval-heading">
            {t("localKnowledge.detail.context.title")}
          </span>
        </SectionHeading>
        <span className="lkd-live-note">{contextualStatusLabel(health?.status, t)}</span>
      </div>
      <p className={detailStyles.sourceSetupDescription}>
        {t("localKnowledge.detail.context.description")}
      </p>
      {health !== undefined ? (
        <div className="lkd-metric-grid">
          <MetricCard
            label={t("localKnowledge.detail.context.retrievalContext")}
            help={t("localKnowledge.detail.help.contextStatus")}
            value={contextualStatusLabel(health.status, t)}
            meta={t("localKnowledge.detail.context.settingsSource", {
              source: contextualSourceText(health.source, t),
            })}
            tone={contextualTone(health.status)}
          />
          <MetricCard
            label={t("localKnowledge.detail.context.model")}
            help={t("localKnowledge.detail.help.contextModel")}
            value={health.modelId ?? t("localKnowledge.detail.context.gatewayDefault")}
            meta={
              health.strict
                ? t("localKnowledge.detail.context.strict")
                : t("localKnowledge.detail.context.nonStrict")
            }
          />
          <MetricCard
            label={t("localKnowledge.detail.context.staleChunks")}
            help={t("localKnowledge.detail.help.contextStale")}
            value={health.staleChunkCount.toString()}
            meta={t("localKnowledge.detail.context.degradedChunks", {
              count: health.degradedChunkCount,
            })}
            tone={staleChunksTone(health)}
          />
        </div>
      ) : null}
      {health !== undefined ? (
        <ContextualHealthCallout status={health.status} live={health.rebuildRequired} />
      ) : null}
      <div className="lkd-connect-row">
        <label
          className="dlg-label"
          htmlFor="lkd-context-enabled"
          title={t("localKnowledge.detail.help.contextEnable")}
        >
          <input
            id="lkd-context-enabled"
            type="checkbox"
            checked={enabled}
            disabled={busy}
            onChange={(event: ChangeEvent<HTMLInputElement>) => setEnabled(event.target.checked)}
          />{" "}
          {t("localKnowledge.detail.context.generateAtIndex")}
        </label>
      </div>
      <div className="lkd-connect-row">
        <label htmlFor="lkd-context-model" className="dlg-label">
          <Explainable description={t("localKnowledge.detail.help.contextModelInput")}>
            {t("localKnowledge.detail.context.modelId")}
          </Explainable>
        </label>
        <input
          id="lkd-context-model"
          type="text"
          className="dlg-input lkd-connect-input"
          value={modelId}
          disabled={busy || !enabled}
          placeholder={t("localKnowledge.detail.context.defaultModelPlaceholder")}
          onChange={(event: ChangeEvent<HTMLInputElement>) => setModelId(event.target.value)}
        />
      </div>
      <div className="lkd-connect-row">
        <label
          className="dlg-label"
          htmlFor="lkd-context-strict"
          title={t("localKnowledge.detail.help.contextStrict")}
        >
          <input
            id="lkd-context-strict"
            type="checkbox"
            checked={strict}
            disabled={busy || !enabled}
            onChange={(event: ChangeEvent<HTMLInputElement>) => setStrict(event.target.checked)}
          />{" "}
          {t("localKnowledge.detail.context.failOnError")}
        </label>
      </div>
      <div className="lkd-connect-row">
        <label htmlFor="lkd-context-max" className="dlg-label">
          <Explainable description={t("localKnowledge.detail.help.contextGeneratedLimit")}>
            {t("localKnowledge.detail.context.generatedLimit")}
          </Explainable>
        </label>
        <input
          id="lkd-context-max"
          type="number"
          min={1}
          className="dlg-input lkd-connect-input"
          value={maxContextChars}
          disabled={busy || !enabled}
          placeholder="480"
          onChange={(event: ChangeEvent<HTMLInputElement>) =>
            setMaxContextChars(event.target.value)
          }
        />
      </div>
      <div className="lkd-connect-row">
        <label htmlFor="lkd-document-context-max" className="dlg-label">
          <Explainable description={t("localKnowledge.detail.help.contextDocumentLimit")}>
            {t("localKnowledge.detail.context.documentLimit")}
          </Explainable>
        </label>
        <input
          id="lkd-document-context-max"
          type="number"
          min={1}
          className="dlg-input lkd-connect-input"
          value={documentContextMaxChars}
          disabled={busy || !enabled}
          placeholder="12000"
          onChange={(event: ChangeEvent<HTMLInputElement>) =>
            setDocumentContextMaxChars(event.target.value)
          }
        />
      </div>
      <Button
        type="button"
        variant="ghost"
        disabled={busy}
        aria-busy={busy}
        title={t("localKnowledge.detail.help.contextSave")}
        onClick={() => void handleSave()}
      >
        {busy ? t("common.saving") : t("localKnowledge.detail.context.save")}
      </Button>
      {message !== null ? (
        <InlineMessage
          role="status"
          tone="ok"
          title={t("localKnowledge.detail.context.savedTitle")}
          body={message}
          icon={<LevelGlyph level="ok" />}
        />
      ) : null}
      {error !== null ? <PodErrorNotice failed="settings" message={error} /> : null}
    </section>
  );
}

// ---------------------------------------------------------------------------
// SourcesSection
// ---------------------------------------------------------------------------

const SOURCE_ICON = {
  folder: Icons.folder,
  files: Icons.files,
  repository: Icons.code,
} as const;

interface SourceStateView {
  readonly tone: PodRowState["tone"];
  readonly glyph: PodRowState["glyph"];
  readonly label: string;
}

/** A document the search model did not take is not processed; only a broken file is unreadable. */
function failedDocumentsLabel(count: number, cause: FailureCause, t: I18nTranslate): string {
  if (cause === "document") {
    return count === 1
      ? t("localKnowledge.source.state.unreadable.one")
      : t("localKnowledge.source.state.unreadable.many", { count });
  }
  return count === 1
    ? t("localKnowledge.source.state.notProcessed.one")
    : t("localKnowledge.source.state.notProcessed.many", { count });
}

/**
 * A source's one state in words (knowledge-pods.html#pod). Documents that could not be read are
 * attention, amber like the partly-read hint, never red: the rest of the pod still answers.
 */
function sourceStateView(
  src: SourceIndexStats,
  running: boolean,
  cause: FailureCause,
  t: I18nTranslate,
): SourceStateView {
  if (running) {
    return { tone: "run", glyph: "clock", label: t("localKnowledge.source.state.processing") };
  }
  if (src.failedCount > 0) {
    return { tone: "warn", glyph: "alert", label: failedDocumentsLabel(src.failedCount, cause, t) };
  }
  if (sourceTotal(src) === 0) {
    return { tone: "hint", glyph: "folder", label: t("localKnowledge.source.state.pending") };
  }
  return { tone: "ok", glyph: "success", label: t("localKnowledge.source.state.indexed") };
}

function lastPathSegment(path: string): string {
  const segments = path.split(/[\\/]+/u).filter((segment) => segment !== "");
  return segments.at(-1) ?? path;
}

function singleFileOf(src: SourceIndexStats): string | undefined {
  if (src.scope.kind !== "files" || src.scope.files.length !== 1) return undefined;
  const [file] = src.scope.files;
  return file === undefined ? undefined : lastPathSegment(file);
}

/**
 * The name a source is shown by. A single added file is named by the file itself, with its
 * folder as the secondary line; a name the person typed for it stays.
 */
export function sourceTitle(src: SourceIndexStats): string {
  const file = singleFileOf(src);
  if (file === undefined || src.scope.kind !== "files") return src.displayName;
  // The server derives a source's name from its folder; compared on that shape, a stored name that
  // matches neither the folder nor the file is one the person typed.
  const stored = derivedSourceNameShape(src.displayName);
  const derived =
    src.displayName === DERIVED_SOURCE_DISPLAY_NAME_FALLBACK ||
    stored === derivedSourceNameShape(lastPathSegment(src.scope.rootPath)) ||
    stored === derivedSourceNameShape(file);
  return derived ? file : src.displayName;
}

/** "Fachunterlagen › Kreditrichtlinien · 6 documents"; a single file shows its folder. */
function sourceMetaLine(src: SourceIndexStats, t: I18nTranslate): string {
  const total = sourceTotal(src);
  const where =
    singleFileOf(src) !== undefined && src.scope.kind === "files"
      ? folderLabel(src.scope.rootPath)
      : scopeLocation(src.scope, t).short;
  if (total === 0) return where;
  const documents =
    total === 1
      ? t("localKnowledge.pod.meta.documents.one")
      : t("localKnowledge.pod.meta.documents.many", { count: total });
  return `${where} · ${documents}`;
}

/** One added file is drawn by its type; a folder, a repository or several files by their kind. */
function SourceIcon({ src }: { readonly src: SourceIndexStats }): ReactNode {
  const file = singleFileOf(src);
  if (file !== undefined) return <FileTypeIcon name={file} size={16} />;
  const Icon = SOURCE_ICON[src.scope.kind];
  return <Icon size={15} />;
}

/** The source's kind as an icon, its name, and where it lives with its count. */
function SourceIdentity({
  src,
  t,
}: {
  readonly src: SourceIndexStats;
  readonly t: I18nTranslate;
}): ReactNode {
  return (
    <>
      <span
        className={podRowStyles.cmpSourceIcon}
        role="img"
        aria-label={t(SOURCE_KIND_LABEL[src.scope.kind])}
      >
        <SourceIcon src={src} />
      </span>
      <div className={podRowStyles.cmpSourceText}>
        <span className={podRowStyles.cmpName} title={sourceTitle(src)}>
          {sourceTitle(src)}
        </span>
        <span className={podRowStyles.cmpSourceLocation} title={scopeLocation(src.scope, t).full}>
          {sourceMetaLine(src, t)}
        </span>
      </div>
    </>
  );
}

/**
 * One row of the pod's documents: its kind as an icon, name, where it lives with its count, the
 * state in words and ⋯ (Choose folder again). The full path is the location's tooltip only.
 */
interface SourceRowProps {
  readonly capsuleId: KnowledgeCapsuleId;
  readonly src: SourceIndexStats;
  /** While a run is under way the folder's last totals would contradict it: it says so instead. */
  readonly running: boolean;
  /** Why the newest run's documents failed; decides whether a failed one was unreadable. */
  readonly failureCause: FailureCause;
  readonly removalFocus: RefObject<HTMLElement | null>;
  readonly onActionComplete: () => void;
}

function sourceMenuItems(
  onRebind: () => void,
  onRemove: () => void,
  t: I18nTranslate,
): readonly ActionsMenuItem[] {
  const rebind: ActionsMenuItem = {
    key: "rebind",
    label: t("localKnowledge.detail.rebind.button"),
    description: t("localKnowledge.detail.help.rebind"),
    onSelect: onRebind,
  };
  return [rebind, { key: "remove", label: t("localKnowledge.source.remove"), onSelect: onRemove }];
}

function SourceRow(props: SourceRowProps): ReactNode {
  const { capsuleId, src, running, onActionComplete } = props;
  const t = useTranslate();
  const [rebinding, setRebinding] = useState(false);
  const removal = useSourceRemoval(capsuleId, src.sourceId, onActionComplete);
  const state = sourceStateView(src, running, props.failureCause, t);
  const rowRef = useRef<HTMLLIElement>(null);
  // The form leaves with its focused field; the row's menu, where it was opened, takes over.
  const closeRebind = (): void => {
    setRebinding(false);
    rowRef.current?.querySelector<HTMLElement>('[aria-haspopup="menu"]')?.focus();
  };
  return (
    <li ref={rowRef} className={podRowStyles.cmpSourceRow} data-testid="pod-source-row">
      <SourceIdentity src={src} t={t} />
      <PodStateLabel {...state} testId="pod-source-state" />
      <ActionsMenu
        label={t("localKnowledge.source.more", { name: sourceTitle(src) })}
        items={sourceMenuItems(() => setRebinding(true), removal.ask, t)}
        disabled={running || removal.pending}
      />
      {removal.asking ? (
        <DisconnectConfirmDialog
          capsuleName={sourceTitle(src)}
          confirmedFocusRef={props.removalFocus}
          onCancel={removal.cancel}
          onConfirm={() => void removal.confirm()}
        />
      ) : null}
      {removal.error !== null ? (
        <div className={podRowStyles.cmpSourceRebind}>
          <PodErrorNotice failed="action" message={removal.error} />
        </div>
      ) : null}
      {rebinding ? (
        <div className={podRowStyles.cmpSourceRebind}>
          <SourceRebindControl
            capsuleId={capsuleId}
            source={src}
            opened
            onClose={closeRebind}
            onRebound={onActionComplete}
          />
        </div>
      ) : null}
    </li>
  );
}

function SourcesSection({
  capsuleId,
  sources,
  running,
  cause,
  removalFocus,
  onActionComplete,
}: {
  readonly capsuleId: KnowledgeCapsuleId;
  readonly sources: readonly SourceIndexStats[];
  readonly running: boolean;
  readonly cause: FailureCause;
  readonly removalFocus: RefObject<HTMLElement | null>;
  readonly onActionComplete: () => void;
}): ReactNode {
  const t = useTranslate();
  // The Documents section names the list; an empty pod shows its Add documents card instead.
  if (sources.length === 0) return null;
  return (
    <ul className={podRowStyles.cmpSourceList} aria-label={t("localKnowledge.detail.sources.list")}>
      {sources.map((src) => (
        <SourceRow
          key={src.sourceId}
          capsuleId={capsuleId}
          src={src}
          running={running}
          failureCause={cause}
          removalFocus={removalFocus}
          onActionComplete={onActionComplete}
        />
      ))}
    </ul>
  );
}

function PrivacySection(): ReactNode {
  const t = useTranslate();
  return (
    <section aria-labelledby="lkd-privacy-heading">
      <SectionHeading help={t("localKnowledge.detail.help.privacy")}>
        <span id="lkd-privacy-heading">{t("localKnowledge.detail.privacy.title")}</span>
      </SectionHeading>
      <ul className="lkd-list" aria-label={t("localKnowledge.detail.privacy.details")}>
        <li className="lkd-source-row">{t("localKnowledge.detail.privacy.localState")}</li>
        <li className="lkd-source-row">{t("localKnowledge.detail.privacy.modelGateway")}</li>
        <li className="lkd-source-row">{t("localKnowledge.detail.privacy.deletion")}</li>
      </ul>
    </section>
  );
}

// ---------------------------------------------------------------------------
// HealthDiagnosticsSection
// Renders ONLY severity, code, message, and page_number.
// Raw extracted text is intentionally absent (browser-safety rule from contracts).
// ---------------------------------------------------------------------------

function diagnosticSeverityLabel(severity: ParserDiagnosticSeverity, t: I18nTranslate): string {
  if (severity === "info") return t("localKnowledge.detail.diagnostics.severity.info");
  if (severity === "warning") return t("localKnowledge.detail.diagnostics.severity.warning");
  return t("localKnowledge.detail.diagnostics.severity.error");
}

const MAX_DIAGNOSTIC_GROUPS = 8;

interface DiagnosticGroup {
  readonly key: string;
  readonly severity: ParserDiagnosticSeverity;
  readonly code: string;
  readonly count: number;
}

function diagnosticGroups(diagnostics: readonly ParserDiagnostic[]): readonly DiagnosticGroup[] {
  const groups = new Map<string, DiagnosticGroup>();
  for (const diag of diagnostics) {
    const key = `${diag.severity}\u0000${diag.code}`;
    const existing = groups.get(key);
    groups.set(key, {
      key,
      severity: diag.severity,
      code: diag.code,
      count: (existing?.count ?? 0) + 1,
    });
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
}

function DiagnosticGroupRow({
  group,
  t,
}: {
  readonly group: DiagnosticGroup;
  readonly t: I18nTranslate;
}): ReactNode {
  const severityLabel = diagnosticSeverityLabel(group.severity, t);
  return (
    <li
      className="lkd-diag-group"
      data-severity={group.severity}
      title={t("localKnowledge.detail.help.diagnosticRow")}
      aria-label={t("localKnowledge.detail.diagnostics.groupAria", {
        severity: severityLabel,
        code: runErrorText(group.code, t),
        count: group.count,
      })}
    >
      <span className="lkd-diag-severity" aria-hidden="true">
        {severityLabel}
      </span>
      <span className="lkd-diag-group-count">{group.count.toString()}x</span>
      <span className={detailStyles.cmpDiagnosticText}>{runErrorText(group.code, t)}</span>
      <code className={detailStyles.cmpDiagnosticCode}>{group.code}</code>
    </li>
  );
}

function DiagnosticRow({
  diag,
  t,
}: {
  readonly diag: ParserDiagnostic;
  readonly t: I18nTranslate;
}): ReactNode {
  const severityLabel = diagnosticSeverityLabel(diag.severity, t);
  return (
    <li
      className="lkd-diag-row"
      data-severity={diag.severity}
      title={t("localKnowledge.detail.help.diagnosticRow")}
      aria-label={
        diag.safeDisplayName
          ? undefined
          : t("localKnowledge.detail.diagnostics.rowAria", {
              severity: severityLabel,
              code: runErrorText(diag.code, t),
            })
      }
    >
      <span className="lkd-diag-severity" aria-hidden="true">
        {severityLabel}
      </span>
      <span className={detailStyles.cmpDiagnosticText}>
        {diag.safeDisplayName && (
          <>
            <FileTypeIcon name={diag.safeDisplayName} size={14} inline />
            <bdi>{diag.safeDisplayName}</bdi>
          </>
        )}{" "}
        {runErrorText(diag.code, t)}
      </span>
      <code className={detailStyles.cmpDiagnosticCode}>{diag.code}</code>
      {diag.pageNumber !== undefined ? (
        <span className="lkd-diag-page">p.{diag.pageNumber.toString()}</span>
      ) : null}
    </li>
  );
}

function HealthDiagnosticsSection({
  diagnostics,
}: {
  readonly diagnostics: readonly ParserDiagnostic[];
}): ReactNode {
  const t = useTranslate();
  const { visibleCount, showAll, setShowAll } = useVisibleRows(diagnostics.length);
  const visible = diagnostics.slice(0, visibleCount);
  const hiddenCount = diagnostics.length - visible.length;
  const groups = diagnosticGroups(diagnostics).slice(0, MAX_DIAGNOSTIC_GROUPS);

  return (
    <section aria-labelledby="lkd-diag-heading">
      <SectionHeading help={t("localKnowledge.detail.help.diagnostics")}>
        <span id="lkd-diag-heading">{t("localKnowledge.detail.diagnostics.title")}</span>
      </SectionHeading>
      {diagnostics.length === 0 ? (
        <p className="lkd-empty-note" data-testid="diag-empty">
          {t("localKnowledge.detail.diagnostics.empty")}
        </p>
      ) : (
        <>
          <ul
            className="lkd-list lkd-diag-group-list"
            aria-label={t("localKnowledge.detail.diagnostics.groupedList")}
          >
            {groups.map((group) => (
              <DiagnosticGroupRow key={group.key} group={group} t={t} />
            ))}
          </ul>
          <ul
            className="lkd-list lkd-diag-list"
            aria-label={t("localKnowledge.detail.diagnostics.list")}
          >
            {visible.map((diag, i) => (
              <DiagnosticRow key={`${diag.code}-${i.toString()}`} diag={diag} t={t} />
            ))}
          </ul>
          <MoreRowsButton
            hiddenCount={hiddenCount}
            noun={t("localKnowledge.detail.rows.diagnostics")}
            oneLabel="localKnowledge.detail.rows.showMore.diagnostic"
            showAll={showAll}
            onToggle={() => setShowAll(!showAll)}
            t={t}
          />
        </>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// IndexingJobsSection
// ---------------------------------------------------------------------------

/** The search model changed under the run: the pod is processed again, nothing broke. */
function stoppedByChangedModel(job: IndexingJobRecord): boolean {
  return job.status === "failed" && failureCause(job.lastError?.code) === "search-model-changed";
}

/** Documents the search model did not take are not processed: the files themselves are fine. */
function completedWithFailuresLabel(job: IndexingJobRecord, t: I18nTranslate): string {
  return failureCause(job.lastError?.code) === "document"
    ? t("localKnowledge.detail.jobs.status.completedWithErrors")
    : t("localKnowledge.detail.jobs.status.completedNotProcessed");
}

function interruptedHistoryJob(job: IndexingJobRecord): boolean {
  return runWasInterrupted({ status: job.status, lastErrorCode: job.lastError?.code });
}

function jobStatusLabel(job: IndexingJobRecord, t: I18nTranslate): string {
  if (interruptedHistoryJob(job)) return t("localKnowledge.pod.state.interrupted");
  const { status } = job;
  if (completedWithFileErrors(job)) return completedWithFailuresLabel(job, t);
  if (stoppedByChangedModel(job)) {
    return searchModelBeingChanged(job.lastError?.code)
      ? t("localKnowledge.detail.jobs.status.modelChanging")
      : t("localKnowledge.detail.jobs.status.modelChanged");
  }
  if (status === "queued") return t("localKnowledge.detail.jobs.status.queued");
  if (status === "running") return t("localKnowledge.detail.jobs.status.running");
  if (status === "succeeded") return t("localKnowledge.detail.jobs.status.succeeded");
  if (status === "failed") return t("localKnowledge.detail.jobs.status.failed");
  return t("localKnowledge.detail.jobs.status.cancelled");
}

// F4 — job.startedAt/finishedAt are unvalidated persisted timestamps; `.toISOString()` throws
// RangeError on an Invalid Date and this route has no boundary above it that catches a thrown
// error (`<Suspense>` only covers the loading state). toSafeIsoString fails closed by omitting
// the `dateTime` attribute instead of crashing the whole page; formatMediumDateTime
// returns the raw value for the visible label of a value that is no date. Both job timestamps render through
// this one component so neither can regress to a raw `.toISOString()` on its own.
function JobTimestamp({ epochMs }: { readonly epochMs: number }): ReactNode {
  const locale = useLocale();
  const iso = toSafeIsoString(epochMs);
  const isoAttribute = iso === undefined ? {} : { dateTime: iso };
  return <time {...isoAttribute}>{formatMediumDateTime(epochMs, locale)}</time>;
}

function FailedCount({
  job,
  t,
}: {
  readonly job: IndexingJobRecord;
  readonly t: I18nTranslate;
}): ReactNode {
  const values = { count: job.failedDocuments };
  const causedByModel = failureCause(job.lastError?.code) !== "document";
  if (job.failedDocuments > 0 && causedByModel) {
    return (
      <span className="lkd-count lkd-count-skip">
        {t("localKnowledge.detail.counts.notProcessed", values)}
      </span>
    );
  }
  // Red only for a failure: a count of none, or a stop on a changed search model, is not one.
  return (
    <span className={`lkd-count ${job.failedDocuments > 0 ? "lkd-count-fail" : "lkd-count-skip"}`}>
      {t("localKnowledge.detail.counts.failed", values)}
    </span>
  );
}

function JobRow({
  job,
  t,
}: {
  readonly job: IndexingJobRecord;
  readonly t: I18nTranslate;
}): ReactNode {
  const calm =
    completedWithFileErrors(job) || stoppedByChangedModel(job) || interruptedHistoryJob(job);
  const statusLabel = jobStatusLabel(job, t);
  const duration =
    job.finishedAt !== undefined
      ? formatDuration(job.finishedAt - job.startedAt)
      : t("localKnowledge.detail.jobs.inProgress");
  return (
    <li
      className="lkd-job-row"
      title={t("localKnowledge.detail.help.jobRow")}
      aria-label={t("localKnowledge.detail.jobs.rowAria", {
        id: job.id,
        status: statusLabel,
      })}
    >
      <span
        className={calm ? `lkd-job-status ${detailStyles.cmpJobWithFileErrors}` : "lkd-job-status"}
        data-status={calm ? undefined : job.status}
      >
        {statusLabel}
      </span>
      <span className="lkd-job-dates">
        <JobTimestamp epochMs={job.startedAt} />
        {job.finishedAt !== undefined ? (
          <>
            {" — "}
            <JobTimestamp epochMs={job.finishedAt} />
          </>
        ) : null}
      </span>
      <span className="lkd-job-duration">{duration}</span>
      <div className="lkd-source-counts" aria-label={t("localKnowledge.detail.documentCounts")}>
        <span className="lkd-count lkd-count-ok">
          {t("localKnowledge.detail.counts.processed", { count: job.processedDocuments })}
        </span>
        <FailedCount job={job} t={t} />
        <span className="lkd-count lkd-count-skip">
          {t("localKnowledge.detail.counts.skipped", { count: job.skippedDocuments })}
        </span>
      </div>
      {job.lastError !== undefined ? (
        <div className={calm ? `lkd-job-error ${detailStyles.cmpCalmJobError}` : "lkd-job-error"}>
          <span>{runErrorText(job.lastError.code, t)}</span>
        </div>
      ) : null}
    </li>
  );
}

function IndexingJobsSection({ jobs }: { readonly jobs: readonly IndexingJobRecord[] }): ReactNode {
  const t = useTranslate();
  const { visibleCount, showAll, setShowAll } = useVisibleRows(jobs.length);
  const visible = jobs.slice(0, visibleCount);
  const hiddenCount = jobs.length - visible.length;

  return (
    <section aria-labelledby="lkd-jobs-heading">
      <SectionHeading help={t("localKnowledge.detail.help.jobs")}>
        <span id="lkd-jobs-heading">{t("localKnowledge.detail.jobs.title")}</span>
      </SectionHeading>
      {jobs.length === 0 ? (
        <p className="lkd-empty-note">{t("localKnowledge.detail.jobs.empty")}</p>
      ) : (
        <>
          <ul className="lkd-list" aria-label={t("localKnowledge.detail.jobs.list")}>
            {visible.map((job) => (
              <JobRow key={job.id} job={job} t={t} />
            ))}
          </ul>
          <MoreRowsButton
            hiddenCount={hiddenCount}
            noun={t("localKnowledge.detail.rows.jobs")}
            oneLabel="localKnowledge.detail.rows.showMore.job"
            showAll={showAll}
            onToggle={() => setShowAll(!showAll)}
            t={t}
          />
        </>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// CapsuleDetail — root export
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// LargeDocumentSection (Epic #1160, Issue #1286)
// Granular per-document progress, partial-coverage badge, retrieval-quality
// warnings, and a Resume control for interrupted large-document jobs.
// ---------------------------------------------------------------------------

function phaseLabel(phase: ExtractionPhase, t: I18nTranslate): string {
  if (phase === "preflight") return t("localKnowledge.detail.large.phase.preflight");
  if (phase === "extracting") return t("localKnowledge.detail.large.phase.extracting");
  if (phase === "extracted") return t("localKnowledge.detail.large.phase.extracted");
  if (phase === "chunking") return t("localKnowledge.detail.large.phase.chunking");
  if (phase === "chunked") return t("localKnowledge.detail.large.phase.chunked");
  if (phase === "embedding") return t("localKnowledge.detail.large.phase.embedding");
  if (phase === "embedded") return t("localKnowledge.detail.large.phase.embedded");
  if (phase === "complete") return t("localKnowledge.detail.large.phase.complete");
  if (phase === "cancelled") return t("localKnowledge.detail.large.phase.cancelled");
  return t("localKnowledge.detail.large.phase.failed");
}

function coverageTone(coverage: CoverageQuality): StatusTone {
  // "text-only" has all the text; only a PDF's images were not looked at.
  if (coverage === "complete" || coverage === "text-only") return "ok";
  if (coverage === "none") return "danger";
  return "warn";
}

interface IndexingRecoverySectionProps {
  readonly focus: ReturnType<typeof useFocusFallback<HTMLElement>>;
  readonly capsuleId: KnowledgeCapsuleId;
  readonly recovery: NonNullable<CapsuleHealth["indexingRecovery"]>;
  readonly onActionComplete: () => void;
  readonly resumeImpl?: typeof resumeCapsuleLargeDocuments;
}

function IndexingRecoverySection({
  capsuleId,
  recovery,
  focus,
  onActionComplete,
  resumeImpl,
}: IndexingRecoverySectionProps): ReactNode {
  const t = useTranslate();
  const { busy, error, resume } = useResumeAction(
    onActionComplete,
    t("localKnowledge.detail.recovery.failed"),
  );
  const handleResume = (): Promise<void> =>
    resume(() => (resumeImpl ?? resumeCapsuleLargeDocuments)(capsuleId, recovery.jobId));

  // A run still under way shows its own card under the header; only a run Keiko's end cut short
  // asks for a step, as a calm amber hint with Continue (knowledge-pods.html#long, Interrupted).
  if (recovery.state !== "resumable") return null;
  const title = t("localKnowledge.detail.recovery.title");
  return (
    <InlineMessage
      role="note"
      {...focus}
      tone="warn"
      title={title}
      icon={<LevelGlyph level="warn" />}
      body={t("localKnowledge.detail.recovery.resumable", {
        sources: recovery.sourceCount,
        processed: recovery.processedDocuments,
      })}
      actions={
        <Button
          variant="primary"
          working={busy}
          aria-label={t("localKnowledge.detail.recovery.resumeAria")}
          onClick={() => void handleResume()}
        >
          {busy
            ? t("localKnowledge.detail.recovery.resuming")
            : t("localKnowledge.pod.action.continue")}
        </Button>
      }
    >
      {error !== null ? <PodErrorNotice failed="resume" {...error} /> : null}
    </InlineMessage>
  );
}

function LargeDocumentRow({
  progress,
  t,
}: {
  readonly progress: LargeDocumentJobProgress;
  readonly t: I18nTranslate;
}): ReactNode {
  return (
    <li className="lkd-source-card" title={t("localKnowledge.detail.help.largeDocumentRow")}>
      <div className="lkd-source-card-head">
        <div className="lkd-source-name" title={progress.safeDisplayName}>
          <FileTypeIcon name={progress.safeDisplayName} size={14} inline />
          {progress.safeDisplayName}
        </div>
        <span className="lkd-source-scope">{phaseLabel(progress.phase, t)}</span>
      </div>
      <div className="lkd-metric-meta">
        <span data-tone={coverageTone(progress.coverage)}>
          {progress.coverage === "text-only"
            ? t("localKnowledge.detail.large.coverage.textOnly")
            : t("localKnowledge.detail.large.coverage", { coverage: progress.coverage })}
        </span>
        {" · "}
        {t(oneOr(progress.processedPages, "localKnowledge.detail.large.pages"), {
          count: progress.processedPages,
        })}
        {" · "}
        {t(oneOr(progress.chunkCount, "localKnowledge.detail.large.chunksEmbedded"), {
          embedded: progress.embeddedChunkCount,
          chunks: progress.chunkCount,
        })}
        {progress.resumable ? ` · ${t("localKnowledge.detail.large.resumable")}` : ""}
      </div>
    </li>
  );
}

interface LargeDocumentSectionProps {
  readonly focus: ReturnType<typeof useFocusFallback<HTMLElement>>;
  readonly capsuleId: KnowledgeCapsuleId;
  readonly health: CapsuleLargeDocumentHealth;
  readonly onActionComplete: () => void;
  readonly jobActive: boolean;
  /** False for a pod that only a sync fills: it has no file to go on reading. */
  readonly canResume: boolean;
  readonly resumeImpl?: typeof resumeCapsuleLargeDocuments;
}

export function resumeButtonLabel(busy: boolean, resumableCount: number, t: I18nTranslate): string {
  if (busy) return t("localKnowledge.detail.large.resuming");
  const key =
    resumableCount === 1
      ? "localKnowledge.detail.large.resume.one"
      : "localKnowledge.detail.large.resume.many";
  return t(key, { count: resumableCount });
}

function LargeDocumentSection({
  capsuleId,
  health,
  focus,
  onActionComplete,
  jobActive,
  canResume,
  resumeImpl,
}: LargeDocumentSectionProps): ReactNode {
  const t = useTranslate();
  const { busy, error, resume } = useResumeAction(
    onActionComplete,
    t("localKnowledge.detail.large.resumeFailed"),
  );
  if (health.progress.length === 0) return null;

  const activePhases = health.progress
    .filter((p) => !isTerminalExtractionPhase(p.phase))
    .map((p) => phaseLabel(p.phase, t));

  const handleResume = (): Promise<void> =>
    resume(() => (resumeImpl ?? resumeCapsuleLargeDocuments)(capsuleId));

  return (
    <section {...focus} aria-labelledby="lkd-large-doc-heading" className="lkd-status-section">
      <div className="lkd-section-title-row">
        <SectionHeading help={t("localKnowledge.detail.help.largeDocuments")}>
          <span id="lkd-large-doc-heading">{t("localKnowledge.detail.large.title")}</span>
        </SectionHeading>
        <span className="lkd-live-note" role="status" aria-live="polite">
          {activePhases.length > 0
            ? t("localKnowledge.detail.large.inProgress", { phases: activePhases.join(", ") })
            : t("localKnowledge.detail.large.idle")}
        </span>
      </div>
      {health.partialCoverageDocuments > 0 ? (
        <InlineMessage
          role="note"
          tone="info"
          title={t("localKnowledge.detail.large.partialCoverage.title")}
          body={t(
            health.partialCoverageDocuments === 1
              ? "localKnowledge.detail.large.partialCoverage.one"
              : "localKnowledge.detail.large.partialCoverage.many",
            { count: health.partialCoverageDocuments },
          )}
          icon={<LevelGlyph level="info" />}
        />
      ) : null}
      <ul className="lkd-list lkd-source-list" aria-label={t("localKnowledge.detail.large.list")}>
        {health.progress.map((progress) => (
          <LargeDocumentRow key={progress.documentId} progress={progress} t={t} />
        ))}
      </ul>
      {health.qualityWarnings.length > 0 ? (
        <ul
          className="lkd-stale-reasons"
          aria-label={t("localKnowledge.detail.large.qualityWarnings")}
        >
          {health.qualityWarnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      ) : null}
      {canResume && health.resumableDocuments.length > 0 ? (
        <Button
          type="button"
          onClick={() => {
            void handleResume();
          }}
          working={busy}
          disabled={jobActive && !busy}
          aria-label={t("localKnowledge.detail.large.resumeAria")}
          title={t("localKnowledge.detail.help.largeResume")}
        >
          {resumeButtonLabel(busy, health.resumableDocuments.length, t)}
        </Button>
      ) : null}
      {error !== null ? <PodErrorNotice failed="resume" {...error} /> : null}
    </section>
  );
}

export interface CapsuleDetailProps {
  readonly capsuleId?: KnowledgeCapsuleId;
  readonly onDeleted?: (response: CapsuleActionResponse) => void;
  /** Leads back to the list inside the window; without it the way back is the page's own link. */
  readonly onBackToPods?: () => void;
  /** Opens Settings › Models, for the "activate a search model" hint. */
  readonly onOpenModelSettings?: () => void;
  // Injectable fetch seam — defaults to the real BFF helper. Tests pass a mock
  // so they never hit the network, following the ConnectorGraph seam pattern.
  readonly fetchDetailImpl?: typeof import("@/lib/local-knowledge-api").fetchCapsuleDetail;
  // Injectable resume seam for the large-document Resume control (tests pass a mock).
  readonly resumeImpl?: typeof resumeCapsuleLargeDocuments;
  readonly updateContextualRetrievalImpl?: typeof updateCapsuleContextualRetrieval;
  /** Injectable seams for the page's actions (tests pass mocks). */
  readonly actionImpls?: Partial<
    Pick<
      CapsuleActionsProps,
      | "connectCapsuleSourceImpl"
      | "deleteCapsuleImpl"
      | "repairCapsuleImpl"
      | "refreshCapsuleImpl"
      | "startIndexingImpl"
      | "cancelIndexingImpl"
      | "fetchCapsuleDetailImpl"
    >
  >;
}

function optionalResumeImplementation(resumeImpl: typeof resumeCapsuleLargeDocuments | undefined): {
  readonly resumeImpl?: typeof resumeCapsuleLargeDocuments;
} {
  if (resumeImpl === undefined) return {};
  return { resumeImpl };
}

// ---------------------------------------------------------------------------
// Pod page — header, documents, Technical details (design-system/knowledge-pods.html#pod)
// ---------------------------------------------------------------------------

/** No search (embedding) model is active: adding documents starts nothing. */
function searchModelMissing(data: CapsuleDetailData): boolean {
  const reason = data.health.embeddingCompatibility?.reason;
  return reason === "gateway-config-missing" || reason === "no-current-embedding-model";
}

function podStateSummary(data: CapsuleDetailData, state: PodRowState, t: I18nTranslate): string {
  const word = t(state.labelKey);
  if (state.kind === "empty") return word;
  const job = latestJob(data);
  const runningTotal =
    state.kind === "processing" && job?.status === "running" ? job.totalDocuments : 0;
  if (job !== undefined && runningTotal > 1) {
    return t("localKnowledge.pod.state.processingCount", {
      done: completedDocuments(job),
      total: runningTotal,
    });
  }
  // One document under way is "1 document"; its own steps show how far it is.
  const count = runningTotal === 1 ? 1 : data.health.documentCount;
  if (count <= 0) return word;
  const documents =
    count === 1
      ? t("localKnowledge.pod.meta.documents.one")
      : t("localKnowledge.pod.meta.documents.many", { count });
  return t("localKnowledge.pod.state.line", { state: word, documents });
}

/**
 * The newest run as the row-state rule reads it. The page has the full job row; it marks a run the
 * server can continue the same way the list does, so page and row always agree.
 */
function podPageRun(data: CapsuleDetailData): PodStateInput["latestRun"] {
  const job = latestJob(data);
  if (job === undefined) return undefined;
  const recovery = data.health.indexingRecovery;
  return {
    status: job.status,
    startedAt: job.startedAt,
    totalDocuments: job.totalDocuments,
    processedDocuments: job.processedDocuments,
    failedDocuments: job.failedDocuments,
    skippedDocuments: job.skippedDocuments,
    resumableDocuments: data.health.resumableDocuments ?? 0,
    ...(job.lastError === undefined ? {} : { lastErrorCode: job.lastError.code }),
    ...(recovery?.state === "resumable" && recovery.jobId === job.id
      ? { resumeJobId: recovery.jobId }
      : {}),
  };
}

/** The pod page's one state, the same rule the list row reads (pod-row-state.ts). */
function podPageState(data: CapsuleDetailData): PodRowState {
  return podState({
    lifecycleState: data.capsule.lifecycleState,
    sourceCount: data.sources.length,
    documentCount: data.health.documentCount,
    searchModelChanged: data.health.embeddingCompatibility?.status === "incompatible",
    failedDocuments: data.health.failedDocuments,
    latestRun: podPageRun(data),
    connectorAuthRef: data.connectorAuthRef,
  });
}

/** When the pod answers, the line names when it was last processed ("processed today, 17:12"). */
function processedAtSuffix(
  data: CapsuleDetailData,
  kind: PodRowState["kind"],
  locale: string,
  t: I18nTranslate,
): string | undefined {
  if (kind !== "ready" && kind !== "partly-read") return undefined;
  const job = latestJob(data);
  if (job?.status !== "succeeded" || job.finishedAt === undefined) return undefined;
  // A stored time that is not a real instant says nothing rather than taking the page down.
  if (Number.isNaN(new Date(job.finishedAt).getTime())) return undefined;
  return processedAtText(job.finishedAt, Date.now(), locale, t);
}

function PodStateLine({ data }: { readonly data: CapsuleDetailData }): ReactNode {
  const t = useTranslate();
  const locale = useLocale();
  const state = podPageState(data);
  const line = podStateSummary(data, state, t);
  const processedAt = processedAtSuffix(data, state.kind, locale, t);
  const label = processedAt === undefined ? line : `${line} · ${processedAt}`;
  return (
    <PodStateLabel tone={state.tone} glyph={state.glyph} label={label} testId="pod-page-state" />
  );
}

/**
 * The header: mark, name with its pencil, state; one row of actions (the next step, Delete, more).
 * While a run is under way the bar of documents sits right under it (knowledge-pods.html#create).
 */
function PodPageHeader({
  titleRef,
  data,
  liveData,
  actions,
  rename,
}: {
  readonly titleRef: RefObject<HTMLHeadingElement | null>;
  readonly data: CapsuleDetailData;
  /** What the run's poll last read; the state line counts along with it while a run is watched. */
  readonly liveData: CapsuleDetailData | null;
  readonly actions: ReactNode;
  /** The pencil beside the name; its form opens under the name. */
  readonly rename: ReactNode;
}): ReactNode {
  return (
    <header className={`lk-header ${podRowStyles.cmpPodHead}`}>
      <span className={podRowStyles.cmpMark} aria-hidden="true">
        <PodMark size={18} />
      </span>
      <div className={podRowStyles.cmpHeadText}>
        <div className={podRowStyles.cmpTitleRow}>
          <h1 ref={titleRef} tabIndex={-1} className={`lk-title ${detailStyles.podTitle}`}>
            {data.capsule.displayName}
          </h1>
          {rename}
        </div>
        <PodStateLine data={liveData ?? data} />
      </div>
      {actions}
    </header>
  );
}

function modelChangedDescription(failed: number, t: I18nTranslate): string {
  if (failed <= 0) return t("localKnowledge.detail.partial.modelChanged.description.none");
  return failed === 1
    ? t("localKnowledge.detail.partial.modelChanged.description.one")
    : t("localKnowledge.detail.partial.modelChanged.description.many", { count: failed });
}

interface PodNotice {
  readonly tone: "hint" | "warn" | "danger";
  readonly title: string;
  readonly description: string;
}

/**
 * Why the pod's failed documents failed. The newest run in which documents failed names it: one that
 * stopped before its first document says nothing about them.
 */
function failedDocumentsCause(data: CapsuleDetailData): FailureCause {
  const job = data.indexingJobs.find((candidate) => candidate.failedDocuments > 0);
  return failureCause(job?.lastError?.code);
}

/**
 * The newest run ended on a changed search model. Header, hint and status say the same: whether the
 * pod answers with the current model already, and what is left to do.
 */
function modelChangedNotice(data: CapsuleDetailData, t: I18nTranslate): PodNotice | undefined {
  const job = latestJob(data);
  if (job === undefined || !stoppedByChangedModel(job)) return undefined;
  // The pod answers with the current model: nothing waits for the person, and nothing may be amber.
  const { kind } = podPageState(data);
  const current = kind === "ready" || kind === "partly-read";
  const tone = current ? "hint" : "warn";
  if (!current && searchModelBeingChanged(job.lastError?.code)) {
    return {
      tone,
      title: t("localKnowledge.detail.partial.modelChanging.title"),
      description: runErrorText(job.lastError?.code, t),
    };
  }
  return {
    tone,
    title: t("localKnowledge.detail.partial.modelChanged.title"),
    description: current
      ? t("localKnowledge.detail.partial.modelChanged.description.current")
      : modelChangedDescription(job.failedDocuments, t),
  };
}

/** A pod left behind by a change of the search model says why it waits, whatever else it holds. */
function earlierModelNotice(data: CapsuleDetailData, t: I18nTranslate): PodNotice | undefined {
  const { kind } = podPageState(data);
  if (kind !== "needs-processing" && kind !== "interrupted") return undefined;
  const compatibility = data.health.embeddingCompatibility;
  // A pod that was never processed has nothing an earlier model could have written.
  if (compatibility?.status !== "incompatible" || data.health.vectorCount === 0) return undefined;
  return {
    tone: "warn",
    title: t("localKnowledge.detail.partial.earlierModel.title"),
    description: compatibilityReasonText(compatibility.reason, t),
  };
}

/** A run that failed as a whole says why on the page, not only under Technical details. */
function failedRunNotice(data: CapsuleDetailData, t: I18nTranslate): PodNotice | undefined {
  if (podPageState(data).kind !== "failed") return undefined;
  return {
    tone: "danger",
    title: t("localKnowledge.detail.partial.failed.title"),
    description: runErrorText(latestJob(data)?.lastError?.code, t),
  };
}

// "The other documents answer" holds only while the pod itself answers.
function unansweredDescription(data: CapsuleDetailData, t: I18nTranslate): string | undefined {
  const { kind } = podPageState(data);
  const { lifecycleState } = data.capsule;
  if (kind !== "needs-processing" && podKeepsAnswering(lifecycleState, data.health)) {
    return undefined;
  }
  if (kind === "interrupted") {
    return t("localKnowledge.detail.partial.needsProcessing.description.interrupted");
  }
  if (lifecycleState === "indexing") {
    return t("localKnowledge.detail.partial.needsProcessing.description.waiting");
  }
  if (lifecycleState === "ready" && compatibilityStatus(data) === "unknown") {
    return t("localKnowledge.detail.partial.needsProcessing.description.noModel");
  }
  return compatibilityStatus(data) === "incompatible"
    ? t("localKnowledge.detail.partial.needsProcessing.description")
    : t("localKnowledge.detail.partial.needsProcessing.description.again");
}

/** The hint's words name the real cause: a search model outage is not an unreadable file. */
function failedDocumentsNotice(data: CapsuleDetailData, t: I18nTranslate): PodNotice {
  const failed = data.health.failedDocuments;
  const unanswered = unansweredDescription(data, t);
  if (failedDocumentsCause(data) === "search-model") {
    return {
      tone: "warn",
      title:
        failed === 1
          ? t("localKnowledge.detail.partial.searchModel.title.one")
          : t("localKnowledge.detail.partial.searchModel.title.many", { count: failed }),
      description: unanswered ?? t("localKnowledge.detail.partial.searchModel.description"),
    };
  }
  return {
    tone: "warn",
    title:
      failed === 1
        ? t("localKnowledge.detail.partial.title.one")
        : t("localKnowledge.detail.partial.title.many", { count: failed }),
    description: unanswered ?? t("localKnowledge.detail.partial.description"),
  };
}

/** Documents that are at fault themselves; a pod in error shows its run's failure instead. */
function repairableDocuments(data: CapsuleDetailData): boolean {
  return (
    data.health.failedDocuments > 0 &&
    data.capsule.lifecycleState !== "error" &&
    failedDocumentsCause(data) !== "search-model-changed"
  );
}

/**
 * Some documents could not be read while the rest answers: an amber hint with one action, never a
 * red block (red is for a run that failed as a whole).
 */
function PartlyReadHint({
  data,
  onRetry,
  disabled,
}: {
  readonly data: CapsuleDetailData;
  readonly onRetry: () => void;
  readonly disabled: boolean;
}): ReactNode {
  const t = useTranslate();
  const blocking = modelChangedNotice(data, t) ?? earlierModelNotice(data, t);
  const repairable = repairableDocuments(data);
  // A changed model is answered by the header's Process now, not by repairing single files. While
  // the pod answers with the current model, files an earlier run could not read are what is left.
  const repair = repairable && (blocking === undefined || blocking.tone === "hint");
  const notice = repair ? failedDocumentsNotice(data, t) : (blocking ?? failedRunNotice(data, t));
  if (notice === undefined) return null;
  const { tone, title, description } = notice;
  return (
    <InlineMessage
      role="note"
      tone={tone}
      title={title}
      body={description}
      icon={<LevelGlyph level={tone} />}
      actions={
        repair ? (
          <Button disabled={disabled} onClick={onRetry}>
            {t("localKnowledge.pod.action.retry")}
          </Button>
        ) : undefined
      }
    />
  );
}

function DocumentsHeading({
  visible,
  describeFolders,
}: {
  readonly visible: boolean;
  readonly describeFolders: boolean;
}): ReactNode {
  const t = useTranslate();
  return (
    <div className={visible ? podRowStyles.cmpDocsHead : "visually-hidden"}>
      <h2 id="lkd-documents-heading" className={detailStyles.sourceSetupTitle}>
        {t("localKnowledge.detail.documents.title")}
      </h2>
      {describeFolders ? (
        <p className={detailStyles.sourceSetupDescription}>
          {t("localKnowledge.detail.documents.description")}
        </p>
      ) : null}
    </div>
  );
}

function DocumentsSection({
  capsuleId,
  data,
  liveData,
  parts,
  reload,
  refresh,
}: {
  readonly capsuleId: KnowledgeCapsuleId;
  readonly data: CapsuleDetailData;
  /** What a watched run's poll last read: the rows say "Processing" with the header, not after. */
  readonly liveData: CapsuleDetailData | null;
  readonly parts: CapsuleActionsParts;
  readonly reload: () => void;
  readonly refresh: () => void;
}): ReactNode {
  const removalFocus = useRef<HTMLElement>(null);
  const hasDocuments = data.sources.length > 0;
  const showHeading = hasDocuments || data.connectorAuthRef !== undefined;
  return (
    <section
      ref={removalFocus}
      tabIndex={-1}
      aria-labelledby="lkd-documents-heading"
      className={showHeading ? podRowStyles.cmpDocsSection : podRowStyles.cmpPodSection}
    >
      <DocumentsHeading
        visible={showHeading}
        describeFolders={hasDocuments && data.connectorAuthRef === undefined}
      />
      {/* With documents, Add documents sits beside the heading (knowledge-pods.html#pod). */}
      <div className={showHeading ? podRowStyles.cmpDocsAdd : podRowStyles.cmpPodSection}>
        {parts.documents}
      </div>
      {renderHtmlManualRefresh(capsuleId, data, reload)}
      <SourcesSection
        capsuleId={capsuleId}
        sources={(liveData ?? data).sources}
        // The same word as the page's state line: an interrupted or paused run is not "processing".
        running={podPageState(liveData ?? data).kind === "processing"}
        cause={failedDocumentsCause(data)}
        removalFocus={removalFocus}
        onActionComplete={refresh}
      />
    </section>
  );
}

interface TechnicalDetailsProps {
  readonly resumeTarget: () => HTMLElement | null;
  readonly refresh: () => void;
  readonly capsuleId: KnowledgeCapsuleId;
  readonly data: CapsuleDetailData;
  /** What a watched run's poll last read; the summary cards follow it while a run is under way. */
  readonly liveData: CapsuleDetailData | null;
  readonly maintenance: ReactNode;
  readonly beginReplacement: CapsuleDetailState["beginReplacement"];
  readonly resumeImpl: typeof resumeCapsuleLargeDocuments | undefined;
  readonly updateContextualRetrievalImpl: typeof updateCapsuleContextualRetrieval | undefined;
}

function largeDocumentJobActive(data: CapsuleDetailData): boolean {
  const status = latestJob(data)?.status;
  return data.capsule.lifecycleState === "indexing" || status === "running" || status === "queued";
}

function countLabel(
  count: number,
  keys: { readonly one: LocalKnowledgeMessageKey; readonly many: LocalKnowledgeMessageKey },
  t: I18nTranslate,
): string {
  return count === 1 ? t(keys.one) : t(keys.many, { count });
}

const LARGE_COUNT_KEYS = {
  one: "localKnowledge.detail.tech.large.count.one",
  many: "localKnowledge.detail.tech.large.count",
} as const;
const JOB_COUNT_KEYS = {
  one: "localKnowledge.detail.tech.jobs.count.one",
  many: "localKnowledge.detail.tech.jobs.count",
} as const;
const NOTE_COUNT_KEYS = {
  one: "localKnowledge.detail.tech.diagnostics.count.one",
  many: "localKnowledge.detail.tech.diagnostics.count",
} as const;

/** The search model card: which model made the vectors, and whether it still matches Settings. */
function searchModelMeta(data: CapsuleDetailData, t: I18nTranslate): string {
  const status = compatibilityStatus(data);
  if (status === "compatible") return t("localKnowledge.detail.tech.model.same");
  if (status === "unknown") return t("localKnowledge.detail.compatibility.unknown");
  return t("localKnowledge.detail.tech.model.differs");
}

function vectorsMeta(data: CapsuleDetailData, t: I18nTranslate): string {
  const { chunkCount, vectorCount } = data.health;
  if (chunkCount === 0) return t("localKnowledge.detail.index.noIndexedChunks");
  const missing = Math.max(0, chunkCount - vectorCount);
  if (missing > 0) return missingVectorsMetaLabel(missing, t);
  return t("localKnowledge.detail.tech.vectors.match");
}

/** When the last run ended ("processed today, 17:12"), or what is left while it runs. */
function lastRunMeta(data: CapsuleDetailData, locale: string, t: I18nTranslate): string {
  const job = latestJob(data);
  if (job?.finishedAt !== undefined && !Number.isNaN(new Date(job.finishedAt).getTime())) {
    return processedAtText(job.finishedAt, Date.now(), locale, t);
  }
  const total = job?.totalDocuments ?? data.health.documentCount;
  return indexRemainingLabel(job, total, completedDocuments(job), t);
}

/** Summary cards are neutral when all is well; only a warning or a failure tints one (calm hints). */
function calmTone(tone: ContextualTone): "neutral" | "warn" | "danger" {
  return tone === "ok" ? "neutral" : tone;
}

/** The three answers an expert looks for first: model, index, last run (knowledge-pods.html#pod). */
function TechSummaryCards({ data }: { readonly data: CapsuleDetailData }): ReactNode {
  const t = useTranslate();
  const locale = useLocale();
  const job = latestJob(data);
  return (
    <div className="lkd-metric-grid" data-testid="pod-tech-summary">
      <MetricCard
        label={t("localKnowledge.detail.tech.model.label")}
        help={t("localKnowledge.detail.help.pinnedModel")}
        value={data.capsule.embeddingModelIdentity.modelId}
        meta={searchModelMeta(data, t)}
        tone={calmTone(compatibilityTone(compatibilityStatus(data)))}
      />
      <MetricCard
        label={t("localKnowledge.detail.tech.vectors.label")}
        help={t("localKnowledge.detail.help.vectors")}
        value={`${data.health.vectorCount.toLocaleString(locale)} / ${data.health.chunkCount.toLocaleString(locale)}`}
        meta={vectorsMeta(data, t)}
        tone={calmTone(data.health.chunkCount > 0 ? missingVectorsTone(data) : "neutral")}
      />
      <MetricCard
        label={t("localKnowledge.detail.tech.last.label")}
        help={t("localKnowledge.detail.help.latestJob")}
        value={latestJobValueLabel(job, t)}
        meta={lastRunMeta(data, locale, t)}
        tone={calmTone(latestJobTone(job))}
      />
    </div>
  );
}

/** One closed row of Technical details: its name left, what it holds right, the controls inside. */
function TechRow({
  id,
  label,
  summary,
  children,
}: {
  readonly id: string;
  readonly label: string;
  readonly summary: string;
  readonly children: ReactNode;
}): ReactNode {
  return (
    <details className={detailStyles.cmpTechRow} data-testid={`pod-tech-${id}`}>
      <summary className={detailStyles.cmpTechRowSummary}>
        <span className={detailStyles.cmpDisclosureChevron} aria-hidden="true">
          <ChevronRIcon size={12} />
        </span>
        <span className={detailStyles.cmpTechRowLabel}>{label}</span>
        <span className={detailStyles.cmpTechRowValue}>{summary}</span>
      </summary>
      <div className={detailStyles.cmpTechRowBody}>{children}</div>
    </details>
  );
}

function syncOnly(data: CapsuleDetailData): boolean {
  return data.connectorOnly ?? data.connectorAuthRef !== undefined;
}

function contextSummary(data: CapsuleDetailData, t: I18nTranslate): string {
  if (syncOnly(data)) return t("localKnowledge.detail.context.status.unavailable");
  const settings = data.capsule.contextualRetrieval;
  if (settings?.enabled !== true) return t("localKnowledge.detail.tech.context.off");
  const model = settings.modelId ?? t("localKnowledge.detail.tech.context.defaultModel");
  return t("localKnowledge.detail.tech.context.on", { model });
}

function LimitsBody(): ReactNode {
  const t = useTranslate();
  const locale = useLocale();
  return (
    <p className="lkd-limit-note" data-testid="pod-tech-limits-body">
      {t("localKnowledge.detail.tech.limits.body", {
        size: formatBytes(LOCAL_KNOWLEDGE_MAX_FILE_BYTES, locale),
        minutes: Math.round(LOCAL_KNOWLEDGE_PARSER_TIMEOUT_MS / 60_000),
      })}
    </p>
  );
}

function IndexRowBody({ data }: { readonly data: CapsuleDetailData }): ReactNode {
  return (
    <>
      <EmbeddingCompatibilitySection data={data} />
      <IndexingStatusSection data={data} />
      <OverviewSection data={data} />
    </>
  );
}

function LargeDocumentsTechRow(props: TechnicalDetailsProps): ReactNode {
  const focus = useFocusFallback<HTMLElement>(props.resumeTarget);
  const t = useTranslate();
  const large = props.data.largeDocumentHealth;
  // Only a pod that holds a large document shows the row; an empty "0 large documents" says nothing.
  if (large === undefined || large.progress.length === 0) return null;
  return (
    <TechRow
      id="large"
      label={t("localKnowledge.detail.tech.row.large")}
      summary={countLabel(large.progress.length, LARGE_COUNT_KEYS, t)}
    >
      <LargeDocumentSection
        capsuleId={props.capsuleId}
        health={large}
        focus={focus}
        onActionComplete={props.refresh}
        jobActive={largeDocumentJobActive(props.data)}
        canResume={props.data.connectorAuthRef === undefined}
        {...optionalResumeImplementation(props.resumeImpl)}
      />
    </TechRow>
  );
}

/** Settings and maintenance: search model and index, context, large documents, maintenance. */
function TechSettingsRows(props: TechnicalDetailsProps): ReactNode {
  const t = useTranslate();
  const { data } = props;
  return (
    <>
      <TechRow
        id="index"
        label={t("localKnowledge.detail.tech.row.index")}
        summary={compatibilityLabel(compatibilityStatus(data), t)}
      >
        <IndexRowBody data={data} />
      </TechRow>
      <TechRow
        id="context"
        label={t("localKnowledge.detail.tech.row.context")}
        summary={contextSummary(data, t)}
      >
        {syncOnly(data) ? (
          <InlineMessage
            role="note"
            tone="hint"
            title={t("localKnowledge.detail.context.connector")}
            icon={<LevelGlyph level="hint" />}
          />
        ) : (
          <ContextualRetrievalSection
            data={data}
            beginReplacement={props.beginReplacement}
            updateImpl={props.updateContextualRetrievalImpl}
          />
        )}
      </TechRow>
      <LargeDocumentsTechRow {...props} />
      {/* Every maintenance run reads the pod's folder; a pod that only a sync fills has none. */}
      {!syncOnly(data) ? (
        <TechRow
          id="maintenance"
          label={t("localKnowledge.detail.tech.row.maintenance")}
          summary={t("localKnowledge.detail.tech.maintenance.summary")}
        >
          {props.maintenance}
        </TechRow>
      ) : null}
    </>
  );
}

/** What happened and what holds: history, file notes, limits, privacy. */
function TechRecordRows({ data }: { readonly data: CapsuleDetailData }): ReactNode {
  const t = useTranslate();
  const locale = useLocale();
  return (
    <>
      <TechRow
        id="jobs"
        label={t("localKnowledge.detail.tech.row.jobs")}
        summary={
          data.indexingJobs.length === 0
            ? t("localKnowledge.detail.tech.jobs.none")
            : countLabel(data.indexingJobs.length, JOB_COUNT_KEYS, t)
        }
      >
        <IndexingJobsSection jobs={data.indexingJobs} />
      </TechRow>
      <TechRow
        id="diagnostics"
        label={t("localKnowledge.detail.tech.row.diagnostics")}
        summary={
          data.parserDiagnostics.length === 0
            ? t("localKnowledge.detail.tech.diagnostics.none")
            : countLabel(data.parserDiagnostics.length, NOTE_COUNT_KEYS, t)
        }
      >
        <HealthDiagnosticsSection diagnostics={data.parserDiagnostics} />
      </TechRow>
      <TechRow
        id="limits"
        label={t("localKnowledge.detail.tech.row.limits")}
        summary={t("localKnowledge.detail.tech.limits.summary", {
          size: formatBytes(LOCAL_KNOWLEDGE_MAX_FILE_BYTES, locale),
        })}
      >
        <LimitsBody />
      </TechRow>
      <TechRow
        id="privacy"
        label={t("localKnowledge.detail.tech.row.privacy")}
        summary={t("localKnowledge.detail.tech.privacy.summary")}
      >
        <PrivacySection />
      </TechRow>
    </>
  );
}

/** Every expert function of the page, closed by default (knowledge-pods.html#pod): three summary
 * cards, then one closed row per topic with the controls inside. */
function TechnicalDetails(props: TechnicalDetailsProps): ReactNode {
  const t = useTranslate();
  const preferenceKey = workspaceStorageKey(
    "keiko.podTechnicalDetails",
    useContext(WorkspaceStorageScopeContext),
  );
  const [expanded, setExpanded] = useState(() => {
    try {
      return window.localStorage.getItem(preferenceKey) === "true";
    } catch {
      return false;
    }
  });
  return (
    <details
      className={detailStyles.advancedDisclosure}
      data-testid="pod-technical-details"
      open={expanded}
      onToggle={({ currentTarget }) => {
        if (expanded === currentTarget.open) return;
        setExpanded(currentTarget.open);
        try {
          window.localStorage.setItem(preferenceKey, String(currentTarget.open));
        } catch {
          // The native disclosure still works with blocked site storage.
        }
      }}
    >
      <summary className={detailStyles.disclosureSummary} aria-expanded={expanded}>
        <span className={detailStyles.cmpDisclosureChevron} aria-hidden="true">
          <ChevronRIcon size={14} />
        </span>
        <span>
          <Explainable description={t("localKnowledge.detail.help.advanced")}>
            {t("localKnowledge.detail.tech.title")}
          </Explainable>
        </span>
        <span className={detailStyles.cmpDisclosureHint}>
          {t("localKnowledge.detail.tech.hint")}
        </span>
      </summary>
      <div className={detailStyles.advancedStack}>
        <TechSummaryCards data={props.liveData ?? props.data} />
        <div className={detailStyles.cmpTechRows}>
          <TechSettingsRows {...props} />
          <TechRecordRows data={props.data} />
        </div>
      </div>
    </details>
  );
}

// Nothing to retry: no pod was chosen, or the chosen one is gone. The way back is the next step.
function NoPodNotice({
  level,
  title,
  back,
  onBack,
}: {
  readonly level: "info" | "warn";
  readonly title: string;
  readonly back: string;
  readonly onBack: (() => void) | undefined;
}): ReactNode {
  return (
    <InlineMessage
      role="alert"
      tone={level}
      title={title}
      icon={<LevelGlyph level={level} />}
      actions={
        onBack === undefined ? (
          <Link href="/local-knowledge" {...ghostLinkProps()}>
            {back}
          </Link>
        ) : (
          <Button variant="ghost" onClick={onBack}>
            {back}
          </Button>
        )
      }
    />
  );
}

interface CapsuleDetailLoadFailureProps {
  readonly capsuleId: KnowledgeCapsuleId;
  readonly loadError: string | null;
  readonly reload: () => void;
  readonly onBackToPods: (() => void) | undefined;
}

function CapsuleDetailLoadFailure({
  capsuleId,
  loadError,
  reload,
  onBackToPods,
}: CapsuleDetailLoadFailureProps): ReactNode {
  const t = useTranslate();
  // Missing capsuleId is not a transient failure — retrying with the same
  // empty id can never succeed. Offer the way back to the overview instead
  // (uiux-fix F033, C229).
  if (capsuleId === "") {
    return (
      <NoPodNotice
        level="info"
        title={t("localKnowledge.detail.noSelection")}
        back={t("localKnowledge.detail.backToLocalKnowledge")}
        onBack={onBackToPods}
      />
    );
  }
  const isMissingCapsule =
    loadError?.includes("NOT_FOUND") === true ||
    loadError?.toLowerCase().includes("not found") === true;
  if (isMissingCapsule) {
    return (
      <NoPodNotice
        level="warn"
        title={t("localKnowledge.detail.notFound")}
        back={t("localKnowledge.overview.backToPods")}
        onBack={onBackToPods}
      />
    );
  }
  return (
    <PodErrorNotice
      failed="load"
      message={loadError ?? undefined}
      actions={
        <Button
          size="sm"
          variant="primary"
          onClick={reload}
          aria-label={t("localKnowledge.detail.retryLoad")}
        >
          {t("common.retry")}
        </Button>
      }
    />
  );
}

function RefreshErrorAlert({
  refreshError,
  refresh,
}: {
  readonly refreshError: string | null;
  readonly refresh: () => void;
}): ReactNode {
  const t = useTranslate();
  if (refreshError === null) return null;
  return (
    <PodErrorNotice
      failed="refresh"
      message={refreshError}
      actions={
        <Button
          size="sm"
          variant="primary"
          onClick={refresh}
          aria-label={t("localKnowledge.detail.retryLoad")}
        >
          {t("common.retry")}
        </Button>
      }
    />
  );
}

interface PodPageProps extends Omit<CapsuleDetailProps, "capsuleId" | "fetchDetailImpl"> {
  readonly capsuleId: KnowledgeCapsuleId;
  readonly state: ReturnType<typeof useCapsuleDetail> & { readonly data: CapsuleDetailData };
  readonly onDeletedPod: (response: CapsuleActionResponse) => void;
}

/** The delete dialog names the one place the files live; several places stay "your files". */
function deleteDetailsOf(
  data: CapsuleDetailData,
  t: I18nTranslate,
): { readonly location?: string } {
  const [only, ...others] = data.sources;
  if (only === undefined || others.length > 0) return {};
  return { location: scopeLocation(only.scope, t).short };
}

/** A folder run with a kept checkpoint can continue. A connector sync starts again. */
function PodRecoveryNotice({
  capsuleId,
  state: { data, refresh },
  resumeTarget,
  resumeImpl,
}: PodPageProps & Pick<TechnicalDetailsProps, "resumeTarget">): ReactNode {
  const focus = useFocusFallback<HTMLElement>(resumeTarget);
  const recovery = data.health.indexingRecovery;
  if (recovery === undefined || data.connectorAuthRef !== undefined) return null;
  return (
    <IndexingRecoverySection
      capsuleId={capsuleId}
      recovery={recovery}
      focus={focus}
      onActionComplete={refresh}
      {...optionalResumeImplementation(resumeImpl)}
    />
  );
}

/** The pod page from top to bottom: header, run, hints, documents, Technical details. */
function PodPageLayout({
  props,
  parts,
  rename,
}: {
  readonly props: PodPageProps;
  readonly parts: CapsuleActionsParts;
  readonly rename: ReactNode;
}): ReactNode {
  const { capsuleId, state } = props;
  const titleRef = useRef<HTMLHeadingElement>(null);
  const resumeTarget = (): HTMLElement | null => parts.nextStepRef.current ?? titleRef.current;
  const { data, reload, refresh } = state;
  return (
    <div className={`lkd-content ${detailStyles.detailContent}`}>
      <PodPageHeader
        titleRef={titleRef}
        data={data}
        liveData={parts.liveDetail}
        actions={parts.headerActions}
        rename={rename}
      />
      {parts.run}
      <RefreshErrorAlert refreshError={state.refreshError} refresh={refresh} />
      <PartlyReadHint
        data={parts.liveDetail ?? data}
        disabled={parts.actionDisabled}
        onRetry={() => parts.requestAction("repair")}
      />
      <PodRecoveryNotice {...props} resumeTarget={resumeTarget} />
      <DocumentsSection
        {...{ capsuleId, data, parts, reload, refresh }}
        liveData={parts.liveDetail}
      />
      <TechnicalDetails
        resumeTarget={resumeTarget}
        refresh={refresh}
        capsuleId={capsuleId}
        data={data}
        liveData={parts.liveDetail}
        maintenance={parts.maintenance}
        beginReplacement={state.beginReplacement}
        resumeImpl={props.resumeImpl}
        updateContextualRetrievalImpl={props.updateContextualRetrievalImpl}
      />
      {parts.dialogs}
    </div>
  );
}

function PodPage(props: PodPageProps): ReactNode {
  const { capsuleId, state } = props;
  const { data, reload, refresh } = state;
  const t = useTranslate();
  const rename = (
    <CapsuleRename
      capsuleId={capsuleId}
      displayName={data.capsule.displayName}
      {...(data.capsule.description !== undefined ? { description: data.capsule.description } : {})}
      onRenamed={reload}
    />
  );
  const layout = (parts: CapsuleActionsParts): ReactNode => (
    <PodPageLayout props={props} parts={parts} rename={rename} />
  );
  return (
    <CapsuleActions
      key={capsuleId}
      capsuleId={capsuleId}
      capsuleDisplayName={data.capsule.displayName}
      sourceCount={data.sources.length}
      sourceSnapshot={data.sources}
      lifecycleState={data.capsule.lifecycleState}
      connectorAuthRef={data.connectorAuthRef}
      podStateKind={podPageState(data).kind}
      documentCount={data.health.documentCount}
      answersWhileIndexing={data.health.answersWhileIndexing === true}
      vectorCompatible={data.health.vectorCompatible}
      contextualRebuildRequired={data.health.contextualRetrieval?.rebuildRequired ?? false}
      searchModelAvailable={!searchModelMissing(data)}
      interrupted={data.health.indexingRecovery?.state === "resumable"}
      onActionComplete={refresh}
      onDeleted={props.onDeletedPod}
      deleteDetails={deleteDetailsOf(data, t)}
      layout={layout}
      {...(props.onOpenModelSettings !== undefined
        ? { onOpenModelSettings: props.onOpenModelSettings }
        : {})}
      {...(data.indexingJobs[0]?.id !== undefined ? { latestJobId: data.indexingJobs[0].id } : {})}
      {...props.actionImpls}
    />
  );
}

export function CapsuleDetail(props: CapsuleDetailProps = {}): ReactNode {
  const t = useTranslate();
  const searchParams = useSearchParams();
  const router = useRouter();
  const capsuleId =
    props.capsuleId ?? ((searchParams.get("capsuleId") ?? "") as KnowledgeCapsuleId);
  const state = useCapsuleDetail(capsuleId, props.fetchDetailImpl);

  function handleDeleted(response: CapsuleActionResponse): void {
    if (props.onDeleted !== undefined) {
      props.onDeleted(response);
      return;
    }
    router.push("/local-knowledge");
  }

  if (state.loadStatus === "loading") {
    return (
      <p role="status" aria-live="polite" className="lk-loading">
        {t("localKnowledge.detail.loading")}
      </p>
    );
  }
  const { data } = state;
  if (state.loadStatus === "error" || data === null) {
    return (
      <CapsuleDetailLoadFailure
        capsuleId={capsuleId}
        loadError={state.loadError}
        reload={state.reload}
        onBackToPods={props.onBackToPods}
      />
    );
  }
  return (
    <PodPage
      {...props}
      capsuleId={capsuleId}
      state={{ ...state, data }}
      onDeletedPod={handleDeleted}
    />
  );
}
