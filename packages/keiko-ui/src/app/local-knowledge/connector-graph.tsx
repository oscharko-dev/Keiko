"use client";

// Issue #197 — Connector graph render layer.
// State lives in connector-graph-state.ts; types in connector-graph-types.ts.

import { Button } from "@/app/components/desktop/widgets/shared/Button";
import Link from "next/link";
import {
  Fragment,
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  type SubmitEvent,
  type ReactNode,
  type RefObject,
} from "react";
import type {
  KnowledgeCapsuleId,
  CapsuleSetId,
  CapsuleLifecycleState,
  ManualRefreshChangeSummary,
  ManualRefreshReasonCode,
} from "@oscharko-dev/keiko-contracts";
import { useDialogTabTrap } from "@/app/components/desktop/hooks/useDialogTabTrap";
import { useModalInteractionLock } from "@/app/components/desktop/hooks/useModalInteractionLock";
import { KnowledgePodDialog } from "./knowledge-pod-dialog";
import {
  knowledgePodGuidanceText,
  manualRefreshReasonText,
  readinessLabelText,
  setReadinessReasonText,
  useLocalKnowledgeTranslate as useTranslate,
  type I18nTranslate,
  type LocalKnowledgeMessageKey,
} from "./local-knowledge-i18n";
import type {
  CapsuleListEntry,
  CapsuleSetListEntry,
  ConnectorGraphProps,
  RowActionKind,
} from "./connector-graph-types";
import { useLocale } from "@/lib/i18n";
import { Icons } from "@/app/components/desktop/Icons";
import { DeletePodDialog, type DeletePodTarget } from "./delete-pod-dialog";
import { DisconnectConfirmDialog } from "./disconnect-dialog";
import { GitHubMark, JiraMark, PodMark, PodSetMark } from "./pod-icon";
import {
  PodGroupHeading,
  PodRow,
  PodStateLabel,
  PodTrashButton,
  openInChat,
  placeOnCanvas,
  podRowStyles,
  type PodNextAction,
} from "./pod-row";
import {
  capsuleNeedsNewSearchModel,
  capsuleRowState,
  capsuleSetRowLevel,
  type PodNextStep,
  type PodRowState,
} from "./pod-row-state";
import { rowRunMeta, rowRunProgress } from "./pod-row-meta";
import { estimableStep } from "./pod-run-model";
import { useRunEstimates, type MeasuredStep } from "./use-run-estimate";
import { useConnectorGraph } from "./connector-graph-state";
import { PodDragHandle } from "./pod-drag-handle";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { CapsuleSetComposeDialog } from "./capsule-set-compose";
import { EmbeddingMigrationPanel } from "./embedding-migration-panel";
import { GitHubPodsPanel } from "@/app/components/desktop/widgets/connectors/GitHubPodsPanel";
import { AtlassianConnectorsPanel } from "@/app/components/desktop/widgets/connectors/AtlassianConnectorsPanel";
import podStyles from "@/app/components/desktop/widgets/connectors/connectors.module.css";
import {
  ActionsMenu,
  type ActionsMenuItem,
} from "@/app/components/desktop/widgets/shared/ActionsMenu";
import { CapsuleDetail } from "./[capsuleId]/capsule-detail";
import {
  LOCAL_KNOWLEDGE_OVERVIEW_REQUESTED_EVENT,
  type LocalKnowledgeConnectorDragPayload,
} from "./connector-drag";
import manualRefreshStyles from "./manual-refresh-panel.module.css";
import setCountsStyles from "./set-counts.module.css";
import detailStyles from "./capsule-detail.module.css";
import { NATIVE_BLOCK_STYLE } from "../components/desktop/native-element-styles";
import { PodErrorNotice } from "./pod-error-notice";

// PascalCase names for the shared glyphs used as JSX components here.
const { back: BackIcon, chevron: ChevronIcon, plus: PlusIcon } = Icons;

// ---------------------------------------------------------------------------
// AlertBanner
// ---------------------------------------------------------------------------

function AlertBanner({
  failed,
  message,
  onRetry,
  onDismiss,
}: {
  readonly failed: "loadList" | "create" | "action";
  readonly message: string;
  readonly onRetry?: () => void;
  readonly onDismiss?: () => void;
}): ReactNode {
  const t = useTranslate();
  return (
    <PodErrorNotice
      failed={failed}
      message={message}
      actions={
        <>
          {onRetry !== undefined ? (
            <Button
              size="sm"
              variant="primary"
              onClick={onRetry}
              aria-label={t("localKnowledge.overview.retryLoadingPods")}
            >
              {t("common.retry")}
            </Button>
          ) : null}
          {/* Without a retry the person can still put the message away (uiux-fix F032, C230). */}
          {onDismiss !== undefined ? (
            <Button size="sm" variant="ghost" onClick={onDismiss}>
              {t("common.dismissError")}
            </Button>
          ) : null}
        </>
      }
    />
  );
}

function CreateCapsuleDialog({
  busy,
  error,
  onCancel,
  onSubmit,
}: {
  readonly busy: boolean;
  readonly error: string | null;
  readonly onCancel: () => void;
  readonly onSubmit: (name: string) => Promise<void>;
}): ReactNode {
  const descriptionId = useId();
  const inputId = useId();
  const errorId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  const t = useTranslate();
  useDialogTabTrap(dialogRef);
  useModalInteractionLock({ initialFocusRef: inputRef });

  // The modal lock only focuses the input on the next animation frame; text typed in the gap was
  // lost (#4335). Focus on mount, synchronously, so the name field owns the keyboard at once.
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) return undefined;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !busy) {
        event.preventDefault();
        onCancel();
      }
    };
    dialog.addEventListener("keydown", handleKeyDown);
    return () => dialog.removeEventListener("keydown", handleKeyDown);
  }, [busy, onCancel]);

  // While busy every control is disabled, which blurs the focused element to
  // document.body. Park focus on the dialog container (tabIndex={-1}) instead;
  // when the request ends and the dialog is still open (error path), move it
  // back to the input (uiux-fix F033, C036).
  const wasBusyRef = useRef(false);
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) return;
    if (busy) {
      wasBusyRef.current = true;
      dialog.focus();
    } else if (wasBusyRef.current) {
      wasBusyRef.current = false;
      inputRef.current?.focus();
    }
  }, [busy]);

  async function handleSubmit(event: SubmitEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const trimmed = name.trim();
    if (trimmed.length === 0) {
      setValidationError(t("localKnowledge.create.validation.nameRequired"));
      return;
    }
    setValidationError(null);
    await onSubmit(trimmed);
  }

  const dialogError = validationError ?? error;
  // A missing entry is said at the field; a create the server refused is a failed action.
  return (
    <KnowledgePodDialog
      dialogRef={dialogRef}
      title={t("localKnowledge.create.title")}
      descriptionId={descriptionId}
    >
      {/* Copy used to promise "creates and indexes it" — POST /capsules only
          creates a Draft; indexing is a separate step on the capsule page
          (uiux-fix F032, C232). */}
      <p id={descriptionId} className="mc-dialog-body">
        {t("localKnowledge.create.description")}
      </p>
      <form onSubmit={(event) => void handleSubmit(event)}>
        <label className="mc-dialog-field" htmlFor={inputId}>
          <span className="mc-dialog-label">{t("localKnowledge.create.nameLabel")}</span>
          <input
            id={inputId}
            ref={inputRef}
            className={podRowStyles.cmpDialogInput}
            value={name}
            disabled={busy}
            autoComplete="off"
            aria-invalid={dialogError !== null}
            aria-describedby={dialogError !== null ? errorId : undefined}
            onChange={(event) => {
              setName(event.target.value);
              if (validationError !== null) setValidationError(null);
            }}
          />
        </label>
        {/* role=alert + field link, matching the Compose dialog (uiux-fix F032, C103). */}
        {validationError !== null ? (
          <div id={errorId} role="alert" aria-live="assertive" className="mc-dialog-error">
            {validationError}
          </div>
        ) : null}
        {validationError === null && error !== null ? (
          <PodErrorNotice id={errorId} failed="create" message={error} />
        ) : null}
        <div className="mc-dialog-actions">
          <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? t("localKnowledge.create.creating") : t("localKnowledge.create.submit")}
          </Button>
        </div>
      </form>
    </KnowledgePodDialog>
  );
}

function guidanceBadgeState(tone: "warning" | "danger" | "muted"): CapsuleLifecycleState {
  if (tone === "danger") return "error";
  if (tone === "warning") return "stale";
  return "draft";
}

function EmbeddingGuidanceBadge({
  guidance,
}: {
  readonly guidance: NonNullable<CapsuleListEntry["knowledgePod"]>["guidance"];
}): ReactNode {
  const t = useTranslate();
  if (guidance === undefined) return null;
  return (
    <span className="lk-badge" data-state={guidanceBadgeState(guidance.tone)}>
      {knowledgePodGuidanceText(guidance, t).label}
    </span>
  );
}

function EmbeddingGuidanceDescription({
  id,
  guidance,
}: {
  readonly id: string;
  readonly guidance: NonNullable<CapsuleListEntry["knowledgePod"]>["guidance"];
}): ReactNode {
  const t = useTranslate();
  if (guidance === undefined) return null;
  return (
    <small id={id}>
      {t("localKnowledge.guidance.summary", knowledgePodGuidanceText(guidance, t))}
    </small>
  );
}

// ---------------------------------------------------------------------------
// ManualRefreshPanel — read-only diagnostics for the most recent explicit HTML
// manual refresh (Epic #1856, Issue #1893). There is no refresh trigger route
// in this epic; this panel only renders what the server already redacted onto
// `KnowledgePodSummary.manualRefresh`. Never renders a raw path/URL/body, and
// never renders the crawl-run fingerprint verbatim (it is an opaque token).
// ---------------------------------------------------------------------------

function manualRefreshBadgeState(
  outcome: ManualRefreshChangeSummary["outcome"],
): CapsuleLifecycleState {
  if (outcome === "updated" || outcome === "unchanged") return "ready";
  if (outcome === "partial") return "stale";
  if (outcome === "failed") return "error";
  return "draft";
}

const MANUAL_REFRESH_OUTCOME_KEYS: Record<
  ManualRefreshChangeSummary["outcome"],
  LocalKnowledgeMessageKey
> = {
  unchanged: "localKnowledge.manualRefresh.outcome.unchanged",
  updated: "localKnowledge.manualRefresh.outcome.updated",
  partial: "localKnowledge.manualRefresh.outcome.partial",
  failed: "localKnowledge.manualRefresh.outcome.failed",
  cancelled: "localKnowledge.manualRefresh.outcome.cancelled",
};

const MANUAL_REFRESH_COUNT_KEYS: Record<
  keyof ManualRefreshChangeSummary["counts"],
  LocalKnowledgeMessageKey
> = {
  addedPages: "localKnowledge.manualRefresh.count.addedPages",
  changedPages: "localKnowledge.manualRefresh.count.changedPages",
  removedPages: "localKnowledge.manualRefresh.count.removedPages",
  movedPages: "localKnowledge.manualRefresh.count.movedPages",
  unchangedPages: "localKnowledge.manualRefresh.count.unchangedPages",
  failedPages: "localKnowledge.manualRefresh.count.failedPages",
  deniedLinks: "localKnowledge.manualRefresh.count.deniedLinks",
};

function manualRefreshCounts(
  counts: ManualRefreshChangeSummary["counts"],
  t: I18nTranslate,
): ReactNode {
  const entries = Object.entries(MANUAL_REFRESH_COUNT_KEYS) as ReadonlyArray<
    [keyof ManualRefreshChangeSummary["counts"], LocalKnowledgeMessageKey]
  >;
  return (
    <dl className="lkd-manual-refresh-counts">
      {entries.map(([key, labelKey]) => (
        <Fragment key={key}>
          <dt>{t(labelKey)}</dt>
          <dd>{counts[key].toString()}</dd>
        </Fragment>
      ))}
    </dl>
  );
}

function manualRefreshGuidanceLines(
  reasonCodes: readonly ManualRefreshReasonCode[],
  t: I18nTranslate,
): ReactNode {
  if (reasonCodes.length === 0) return null;
  return (
    <ul className="lkd-manual-refresh-guidance">
      {reasonCodes.map((code) => (
        <li key={code}>{manualRefreshReasonText(code, t)}</li>
      ))}
    </ul>
  );
}

function ManualRefreshPanel({
  manualRefresh,
  headingId,
}: {
  readonly manualRefresh: ManualRefreshChangeSummary | undefined;
  readonly headingId: string;
}): ReactNode {
  const t = useTranslate();
  if (manualRefresh === undefined) return null;
  const removalSkipped = manualRefresh.removalDetection === "not-evaluated-page-limit";
  return (
    <section
      className={`lkd-manual-refresh ${manualRefreshStyles.panelScope}`}
      aria-labelledby={headingId}
    >
      <div className="lkd-manual-refresh-heading">
        <span id={headingId} className="lkd-manual-refresh-title">
          {t("localKnowledge.manualRefresh.title")}
        </span>
        <span className="lk-badge" data-state={manualRefreshBadgeState(manualRefresh.outcome)}>
          {t(MANUAL_REFRESH_OUTCOME_KEYS[manualRefresh.outcome])}
        </span>
      </div>
      {manualRefreshCounts(manualRefresh.counts, t)}
      {removalSkipped ? (
        <p className="lkd-manual-refresh-note">{t("localKnowledge.manualRefresh.removalNote")}</p>
      ) : null}
      {manualRefreshGuidanceLines(manualRefresh.reasonCodes, t)}
    </section>
  );
}

type CapsuleSetReadinessSummary = NonNullable<
  NonNullable<CapsuleSetListEntry["knowledgePod"]>["setReadiness"]
>;

function setReasonLabels(
  setReadiness: CapsuleSetReadinessSummary,
  t: I18nTranslate,
): readonly string[] {
  return setReadiness.reasonCodes.map((code) => setReadinessReasonText(code, t));
}

function setCountsEntries(
  counts: NonNullable<NonNullable<CapsuleSetListEntry["knowledgePod"]>["counts"]>,
  setReadiness: CapsuleSetReadinessSummary | undefined,
): ReadonlyArray<readonly [LocalKnowledgeMessageKey, string]> {
  const base: ReadonlyArray<readonly [LocalKnowledgeMessageKey, string]> = [
    ["localKnowledge.set.count.pods", counts.capsuleCount.toString()],
    ["localKnowledge.set.count.sources", counts.sourceCount.toString()],
    ["localKnowledge.set.count.docs", counts.documentCount.toString()],
    ["localKnowledge.set.count.chunks", counts.chunkCount.toString()],
    ["localKnowledge.set.count.vectors", counts.vectorCount.toString()],
  ];
  if (setReadiness === undefined) return base;
  return [
    ...base,
    ["localKnowledge.set.count.ready", setReadiness.readyCount.toString()],
    ["localKnowledge.set.count.degraded", setReadiness.degradedCount.toString()],
    ["localKnowledge.set.count.unavailable", setReadiness.unavailableCount.toString()],
    ["localKnowledge.set.count.policyDenied", setReadiness.deniedCount.toString()],
    ["localKnowledge.set.count.indexing", setReadiness.indexingCount.toString()],
    ["localKnowledge.set.count.stale", setReadiness.staleCount.toString()],
    ["localKnowledge.set.count.error", setReadiness.errorCount.toString()],
    ["localKnowledge.set.count.missing", setReadiness.missingCount.toString()],
  ];
}

// Structured definition list instead of one long slash-joined string (AUDIT-E1821-005):
// warnings/counts should reduce ambiguity, not become a wall of status text (#1931 engineering
// notes). Follows the same dt/dd + reasons-list pattern as manualRefreshCounts above.
function SetCountsList({ set }: { readonly set: CapsuleSetListEntry }): ReactNode {
  const t = useTranslate();
  const counts = set.knowledgePod?.counts;
  if (counts === undefined) {
    return <>{t("localKnowledge.set.podCountText", { count: set.capsuleCount })}</>;
  }
  const setReadiness = set.knowledgePod?.setReadiness;
  const entries = setCountsEntries(counts, setReadiness);
  const reasonLabels = setReadiness === undefined ? [] : setReasonLabels(setReadiness, t);
  return (
    <>
      <dl className="lkd-set-counts">
        {entries.map(([labelKey, value]) => (
          <Fragment key={labelKey}>
            <dt>{t(labelKey)}</dt>
            <dd>{value}</dd>
          </Fragment>
        ))}
      </dl>
      {reasonLabels.length > 0 ? (
        <ul className="lkd-set-counts-reasons">
          <li>{t("localKnowledge.set.reasonsSummary", { reasons: reasonLabels.join(", ") })}</li>
        </ul>
      ) : null}
    </>
  );
}

// ---------------------------------------------------------------------------
// Rows — one shape for every kind (design-system/knowledge-pods.html#overview)
// ---------------------------------------------------------------------------

function capsulePayload(capsule: CapsuleListEntry): LocalKnowledgeConnectorDragPayload {
  return {
    kind: "capsule",
    id: capsule.id,
    label: capsule.displayName,
    lifecycleState: capsule.lifecycleState,
  };
}

function capsuleSetPayload(capsuleSet: CapsuleSetListEntry): LocalKnowledgeConnectorDragPayload {
  return {
    kind: "capsule-set",
    id: capsuleSet.id,
    label: capsuleSet.displayName,
    lifecycleState: capsuleSet.knowledgePod?.readiness ?? "unknown",
  };
}

function documentCountText(capsule: CapsuleListEntry, t: I18nTranslate): string {
  const count = capsule.knowledgePod?.counts?.documentCount;
  if (count === undefined || count <= 0) return t("localKnowledge.pod.meta.added");
  if (count === 1) return t("localKnowledge.pod.meta.documents.one");
  return t("localKnowledge.pod.meta.documents.many", { count });
}

/**
 * One meta line in plain words: where the run stands when the state is about a run, otherwise what
 * the pod holds and why it needs processing when it does.
 */
function capsuleMeta(
  capsule: CapsuleListEntry,
  state: PodRowState,
  remainingMs: number | undefined,
  locale: string,
  t: I18nTranslate,
): string {
  if (capsule.sourceCount === 0) return t("localKnowledge.pod.meta.empty");
  const documents = documentCountText(capsule, t);
  const run = rowRunMeta(
    {
      kind: state.kind,
      run: capsule.latestRun,
      documents,
      remainingMs,
      answering: capsule.knowledgePod?.answersWhileIndexing === true,
      now: Date.now(),
      locale,
    },
    t,
  );
  if (run !== undefined) return run;
  return capsuleNeedsNewSearchModel(capsule)
    ? `${documents} · ${t("localKnowledge.pod.meta.modelChanged")}`
    : documents;
}

/** The step of a processing pod's large document that an estimate can be made for, per pod. */
function measuredPodSteps(
  capsules: readonly CapsuleListEntry[],
): ReadonlyMap<string, MeasuredStep> {
  const steps = new Map<string, MeasuredStep>();
  for (const capsule of capsules) {
    const large = capsule.latestRun?.largeDocument;
    const step = large === undefined ? undefined : estimableStep(large);
    if (step !== undefined) steps.set(String(capsule.id), step);
  }
  return steps;
}

interface CapsuleRowHandlers {
  readonly onStart: (id: KnowledgeCapsuleId) => void;
  readonly onContinue: (id: KnowledgeCapsuleId, resumeJobId: string | undefined) => void;
  readonly onCancel: (id: KnowledgeCapsuleId) => void;
  readonly onDisconnect: (id: KnowledgeCapsuleId) => void;
  readonly onOpen: (id: KnowledgeCapsuleId) => void;
  readonly onDelete: (capsule: CapsuleListEntry) => void;
}

interface RowActionProps {
  readonly capsule: CapsuleListEntry;
  readonly handlers: CapsuleRowHandlers;
  readonly busy: boolean;
  // Which action is in flight on THIS row (null while idle) — the triggered button swaps its
  // label and announces aria-busy (uiux-fix F048, C233).
  readonly busyKind: RowActionKind | null;
  /** About how long the run still needs, when the estimate rules allow one. */
  readonly remainingMs?: number | undefined;
}

const NEXT_STEP_LABELS: Readonly<
  Record<
    PodNextStep,
    {
      readonly label: LocalKnowledgeMessageKey;
      readonly busy?: LocalKnowledgeMessageKey;
      readonly kind?: RowActionKind;
    }
  >
> = {
  "add-documents": { label: "localKnowledge.pod.action.addDocuments" },
  pause: {
    label: "localKnowledge.pod.action.pause",
    busy: "localKnowledge.pod.action.pausing",
    kind: "cancel",
  },
  "process-now": {
    label: "localKnowledge.pod.action.processNow",
    busy: "localKnowledge.pod.action.starting",
    kind: "index",
  },
  retry: {
    label: "localKnowledge.pod.action.retry",
    busy: "localKnowledge.pod.action.starting",
    kind: "index",
  },
  "use-in-chat": { label: "localKnowledge.pod.action.useInChat" },
  continue: {
    label: "localKnowledge.pod.action.continue",
    busy: "localKnowledge.pod.action.starting",
    kind: "index",
  },
  show: { label: "localKnowledge.pod.action.show" },
};

function runNextStep(step: PodNextStep, props: RowActionProps): void {
  const { id } = props.capsule;
  if (step === "add-documents" || step === "show") props.handlers.onOpen(id);
  else if (step === "continue") props.handlers.onContinue(id, props.capsule.latestRun?.resumeJobId);
  else if (step === "pause") props.handlers.onCancel(id);
  else if (step === "use-in-chat") openInChat(capsulePayload(props.capsule));
  else props.handlers.onStart(id);
}

function capsuleNextAction(
  step: PodNextStep | undefined,
  props: RowActionProps,
  t: I18nTranslate,
): PodNextAction | undefined {
  if (step === undefined) return undefined;
  const view = NEXT_STEP_LABELS[step];
  const busy = view.kind !== undefined && props.busyKind === view.kind;
  const label = t(busy && view.busy !== undefined ? view.busy : view.label);
  return {
    label,
    ariaLabel: t("localKnowledge.pod.action.named", {
      action: label,
      name: props.capsule.displayName,
    }),
    busy,
    disabled: props.busy,
    onClick: () => runNextStep(step, props),
  };
}

function useCapsuleMenuItems(props: RowActionProps): readonly ActionsMenuItem[] {
  const t = useTranslate();
  const { capsule } = props;
  return [
    {
      key: "details",
      label: t("localKnowledge.pod.menu.open"),
      onSelect: () => props.handlers.onOpen(capsule.id),
    },
    {
      key: "place",
      label: t("localKnowledge.pod.menu.placeOnCanvas"),
      onSelect: () => placeOnCanvas(capsulePayload(capsule)),
    },
    {
      key: "disconnect",
      label: t("localKnowledge.pod.menu.removeDocuments"),
      onSelect: () => props.handlers.onDisconnect(capsule.id),
    },
  ];
}

function CapsuleRow(props: RowActionProps): ReactNode {
  const { capsule, busy } = props;
  const t = useTranslate();
  const locale = useLocale();
  const manualRefreshHeadingId = useId();
  const state = capsuleRowState(capsule, props.busyKind === "delete");
  const menuItems = useCapsuleMenuItems(props);
  const name = capsule.displayName;
  return (
    <>
      <article
        aria-label={t("localKnowledge.row.article", { name })}
        aria-busy={busy}
        className="lk-capsule-row"
      >
        <PodRow
          identity={
            <PodDragHandle
              payload={capsulePayload(capsule)}
              name={name}
              meta={capsuleMeta(capsule, state, props.remainingMs, locale, t)}
              progress={rowRunProgress(state.kind, capsule.latestRun)}
              label={t("localKnowledge.row.openPod", { name })}
              title={t("localKnowledge.row.openPodTitle")}
              disabled={busy}
              onOpen={() => props.handlers.onOpen(capsule.id)}
            />
          }
          state={<PodStateLabel tone={state.tone} glyph={state.glyph} label={t(state.labelKey)} />}
          next={capsuleNextAction(state.next, props, t)}
          trash={
            <PodTrashButton
              label={t("localKnowledge.pod.action.delete", { name })}
              title={t("common.delete")}
              disabled={busy || state.kind === "deleting"}
              onClick={() => props.handlers.onDelete(capsule)}
            />
          }
          menuLabel={t("localKnowledge.pod.action.more", { name })}
          menuItems={menuItems}
          busy={busy}
        />
      </article>
      <ManualRefreshPanel
        manualRefresh={capsule.knowledgePod?.manualRefresh}
        headingId={manualRefreshHeadingId}
      />
    </>
  );
}

// ---------------------------------------------------------------------------
// EmptyState
// ---------------------------------------------------------------------------

function EmptyState({
  creating,
  onCreateCapsule,
}: {
  readonly creating: boolean;
  readonly onCreateCapsule: () => void;
}): ReactNode {
  const t = useTranslate();
  return (
    <div data-testid="empty-state" className="lk-empty">
      <span aria-hidden="true" className="lk-empty-icon">
        <span className={detailStyles.capsulePodGlyph} />
      </span>
      <div>
        <p className="lk-empty-title">{t("localKnowledge.overview.emptyTitle")}</p>
        <p className="lk-empty-body">{t("localKnowledge.overview.emptyBody")}</p>
      </div>
      <Button type="button" disabled={creating} onClick={onCreateCapsule} variant="primary">
        {creating ? t("localKnowledge.create.creating") : t("localKnowledge.overview.createFirst")}
      </Button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// CapsuleSection — the Documents group
// ---------------------------------------------------------------------------

interface CapsuleSectionProps {
  readonly capsules: readonly CapsuleListEntry[];
  readonly handlers: CapsuleRowHandlers;
  readonly isLoading: boolean;
  readonly actionBusy: KnowledgeCapsuleId | null;
  readonly actionKind: RowActionKind | null;
}

/** The Documents group; a group shows only while it has a pod. */
function CapsuleSection(props: CapsuleSectionProps): ReactNode {
  const { capsules, isLoading } = props;
  const t = useTranslate();
  const headingId = useId();
  if (isLoading) {
    return (
      <p role="status" aria-live="polite" className="lk-loading">
        {t("localKnowledge.overview.loadingPods")}
      </p>
    );
  }
  if (capsules.length === 0) return null;
  return (
    <>
      <PodGroupHeading id={headingId}>{t("localKnowledge.hub.group.documents")}</PodGroupHeading>
      <CapsuleList
        capsules={capsules}
        actionBusy={props.actionBusy}
        actionKind={props.actionKind}
        handlers={props.handlers}
      />
    </>
  );
}

/** The rows; the estimate per pod follows the overview's own 2 s refresh. */
function CapsuleList(props: Omit<CapsuleSectionProps, "isLoading">): ReactNode {
  const { capsules, actionBusy, actionKind } = props;
  const t = useTranslate();
  const estimates = useRunEstimates(measuredPodSteps(capsules), capsules);
  return (
    <ul aria-label={t("localKnowledge.overview.podList")} className={podRowStyles.cmpPodList}>
      {capsules.map((capsule) => (
        <li key={capsule.id}>
          <CapsuleRow
            capsule={capsule}
            busy={actionBusy === capsule.id}
            busyKind={actionBusy === capsule.id ? actionKind : null}
            remainingMs={estimates.get(String(capsule.id))}
            handlers={props.handlers}
          />
        </li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------------------
// CapsuleSetRow — the Collections group
// ---------------------------------------------------------------------------

/** What the old set row showed at rest; now opened from the row's menu, same content. */
function CapsuleSetDetails({
  id,
  capsuleSet,
}: {
  readonly id: string;
  readonly capsuleSet: CapsuleSetListEntry;
}): ReactNode {
  const t = useTranslate();
  const guidance = capsuleSet.knowledgePod?.guidance;
  const guidanceDescriptionId = useId();
  return (
    <div id={id} className={`${podRowStyles.cmpDetails} ${setCountsStyles.scope}`}>
      {t("localKnowledge.set.readinessSummary", {
        readiness: readinessLabelText(capsuleSet.knowledgePod?.readiness, t),
      })}
      <SetCountsList set={capsuleSet} />
      <EmbeddingGuidanceBadge guidance={guidance} />
      <EmbeddingGuidanceDescription id={guidanceDescriptionId} guidance={guidance} />
    </div>
  );
}

function useCapsuleSetMenuItems(
  capsuleSet: CapsuleSetListEntry,
  detailsOpen: boolean,
  toggleDetails: () => void,
): readonly ActionsMenuItem[] {
  const t = useTranslate();
  return [
    {
      key: "details",
      label: t(detailsOpen ? "common.dismiss" : "localKnowledge.pod.menu.details"),
      onSelect: toggleDetails,
    },
    {
      key: "place",
      label: t("localKnowledge.pod.menu.placeOnCanvas"),
      onSelect: () => placeOnCanvas(capsuleSetPayload(capsuleSet)),
    },
  ];
}

/** A pod's display name by id, so a collection's row can name its members. */
function podNamesById(capsules: readonly CapsuleListEntry[]): ReadonlyMap<string, string> {
  return new Map(capsules.map((capsule) => [String(capsule.id), capsule.displayName]));
}

/** "Kreditrichtlinien + Produktblätter" (knowledge-pods.html#overview); past three names, or
 * when a member's name is unknown, the count. */
function collectionMeta(
  capsuleSet: CapsuleSetListEntry,
  podNames: ReadonlyMap<string, string>,
  t: ReturnType<typeof useTranslate>,
): string {
  const ids = capsuleSet.knowledgePod?.memberIds ?? [];
  const names = ids.flatMap((id) => {
    const name = podNames.get(id);
    return name === undefined ? [] : [name];
  });
  if (names.length === 0 || names.length !== ids.length || names.length > 3) {
    return t("localKnowledge.set.podCountBadge", { count: capsuleSet.capsuleCount });
  }
  return names.join(" + ");
}

function CapsuleSetRow({
  capsuleSet,
  podNames,
  onDelete,
  deleteBusy,
}: {
  readonly capsuleSet: CapsuleSetListEntry;
  readonly podNames: ReadonlyMap<string, string>;
  readonly onDelete: () => void;
  readonly deleteBusy: boolean;
}): ReactNode {
  const t = useTranslate();
  const detailsId = useId();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const name = capsuleSet.displayName;
  const readiness = capsuleSet.knowledgePod?.readiness;
  const level = capsuleSetRowLevel(readiness);
  const menuItems = useCapsuleSetMenuItems(capsuleSet, detailsOpen, () =>
    setDetailsOpen((open) => !open),
  );
  const useLabel = t("localKnowledge.pod.action.useInChat");
  return (
    <article
      aria-label={t("localKnowledge.set.article", { name })}
      aria-busy={deleteBusy}
      className="lk-capsule-row lk-capsule-row--set"
    >
      <div className={podRowStyles.cmpRowStack}>
        <PodRow
          identity={
            <PodDragHandle
              payload={capsuleSetPayload(capsuleSet)}
              name={name}
              meta={collectionMeta(capsuleSet, podNames, t)}
              label={t("localKnowledge.set.dragSet", { name })}
              title={t("localKnowledge.set.dragSetTitle")}
              disabled={deleteBusy}
            />
          }
          state={
            <PodStateLabel
              tone={level.tone}
              glyph={level.glyph}
              label={readinessLabelText(readiness, t)}
            />
          }
          next={{
            label: useLabel,
            ariaLabel: t("localKnowledge.pod.action.named", { action: useLabel, name }),
            disabled: deleteBusy,
            onClick: () => openInChat(capsuleSetPayload(capsuleSet)),
          }}
          trash={
            <PodTrashButton
              label={t("localKnowledge.pod.action.delete", { name })}
              title={t("common.delete")}
              disabled={deleteBusy}
              onClick={onDelete}
            />
          }
          menuLabel={t("localKnowledge.pod.action.more", { name })}
          menuItems={menuItems}
          busy={deleteBusy}
        />
        {detailsOpen ? <CapsuleSetDetails id={detailsId} capsuleSet={capsuleSet} /> : null}
      </div>
    </article>
  );
}

function CapsuleSetSection({
  capsuleSets,
  podNames,
  onDelete,
  deleteBusyId,
}: {
  readonly capsuleSets: readonly CapsuleSetListEntry[];
  readonly podNames: ReadonlyMap<string, string>;
  readonly onDelete: (capsuleSet: CapsuleSetListEntry) => void;
  readonly deleteBusyId: CapsuleSetId | null;
}): ReactNode {
  const t = useTranslate();
  if (capsuleSets.length === 0) return null;
  return (
    <>
      <PodGroupHeading>{t("localKnowledge.hub.group.collections")}</PodGroupHeading>
      <ul aria-label={t("localKnowledge.set.list")} className={podRowStyles.cmpPodList}>
        {capsuleSets.map((capsuleSet) => (
          <li key={capsuleSet.id}>
            <CapsuleSetRow
              capsuleSet={capsuleSet}
              podNames={podNames}
              onDelete={() => onDelete(capsuleSet)}
              deleteBusy={deleteBusyId === capsuleSet.id}
            />
          </li>
        ))}
      </ul>
    </>
  );
}

// ---------------------------------------------------------------------------
// Create pod — one button, then the kind (design-system/knowledge-pods.html#create)
// ---------------------------------------------------------------------------

interface CreatePodHandlers {
  readonly onDocuments: () => void;
  readonly onJira: () => void;
  readonly onGitHub: () => void;
  readonly onCollection: () => void;
}

function useCreatePodItems(
  collectionDisabled: boolean,
  handlers: CreatePodHandlers,
): readonly ActionsMenuItem[] {
  const t = useTranslate();
  return [
    {
      key: "documents",
      label: t("localKnowledge.hub.kind.documents"),
      description: t("localKnowledge.hub.kind.documents.description"),
      icon: (
        <span className={podRowStyles.cmpMenuMark}>
          <PodMark />
        </span>
      ),
      onSelect: handlers.onDocuments,
    },
    {
      key: "jira",
      label: /* i18n-exempt: Jira is a product trademark. */ "Jira",
      description: t("localKnowledge.hub.kind.jira.description"),
      icon: <JiraMark />,
      onSelect: handlers.onJira,
    },
    {
      key: "github",
      label: /* i18n-exempt: GitHub is a product trademark. */ "GitHub",
      description: t("localKnowledge.hub.kind.github.description"),
      icon: (
        <span className={podRowStyles.cmpMenuMarkNeutral}>
          <GitHubMark />
        </span>
      ),
      onSelect: handlers.onGitHub,
    },
    {
      key: "collection",
      label: t("localKnowledge.hub.kind.collection"),
      description: t(
        collectionDisabled
          ? "localKnowledge.overview.combineDisabledHint"
          : "localKnowledge.hub.kind.collection.description",
      ),
      icon: (
        <span className={podRowStyles.cmpMenuMark}>
          <PodSetMark />
        </span>
      ),
      disabled: collectionDisabled,
      onSelect: handlers.onCollection,
    },
  ];
}

function CreatePodMenu({
  creating,
  collectionDisabled,
  handlers,
}: {
  readonly creating: boolean;
  readonly collectionDisabled: boolean;
  readonly handlers: CreatePodHandlers;
}): ReactNode {
  const t = useTranslate();
  const items = useCreatePodItems(collectionDisabled, handlers);
  return (
    <ActionsMenu
      label={t("localKnowledge.hub.createMenu")}
      items={items}
      disabled={creating}
      triggerVariant="primary"
      triggerClassName={podRowStyles.cmpCreateTrigger}
      trigger={
        <>
          <PlusIcon size={14} />
          <span>
            {creating ? t("localKnowledge.create.creating") : t("localKnowledge.hub.create")}
          </span>
          <ChevronIcon size={12} />
        </>
      }
    />
  );
}

// ---------------------------------------------------------------------------
// GraphPageHeader — title, one line on what the window is for, Create pod, alert banners
// ---------------------------------------------------------------------------

interface GraphPageHeaderProps {
  readonly creating: boolean;
  readonly createDialogOpen: boolean;
  readonly collectionDisabled: boolean;
  readonly showBackToWorkspace: boolean;
  readonly loadStatus: string;
  readonly loadError: string | null;
  readonly actionError: string | null;
  readonly createError: string | null;
  readonly headingRef: RefObject<HTMLHeadingElement | null>;
  readonly reload: () => void;
  readonly createHandlers: CreatePodHandlers;
  readonly onDismissCreateError: () => void;
  readonly onDismissActionError: () => void;
}

function GraphPageHeader(props: GraphPageHeaderProps): ReactNode {
  const { loadStatus, loadError, actionError, createError, headingRef } = props;
  const t = useTranslate();
  return (
    <>
      <header className={`lk-header ${podStyles.cmpEmbeddedToolbar}`}>
        <div className={`${podRowStyles.cmpHeadText} ${podRowStyles.cmpOverviewHeadText}`}>
          <h1 ref={headingRef} tabIndex={-1} className={`lk-title ${podStyles.cmpPodTitle}`}>
            {t("localKnowledge.overview.sectionLabel")}
          </h1>
          <p className={podRowStyles.cmpSubtitle}>{t("localKnowledge.hub.subtitle")}</p>
        </div>
        <div
          className={`lk-header-actions ${podStyles.cmpPodToolbarActions} ${podRowStyles.cmpOverviewActions}`}
        >
          {props.showBackToWorkspace ? (
            <Link href="/" className="lk-btn lk-btn-ghost">
              {t("localKnowledge.overview.backToWorkspace")}
            </Link>
          ) : null}
          <CreatePodMenu
            creating={props.creating}
            collectionDisabled={props.collectionDisabled}
            handlers={props.createHandlers}
          />
        </div>
      </header>
      {loadStatus === "error" && loadError !== null ? (
        <AlertBanner failed="loadList" message={loadError} onRetry={props.reload} />
      ) : null}
      {/* While the create dialog is open the same message already shows inside it (C230). */}
      {createError !== null && !props.createDialogOpen ? (
        <AlertBanner failed="create" message={createError} onDismiss={props.onDismissCreateError} />
      ) : null}
      {actionError !== null ? (
        <AlertBanner failed="action" message={actionError} onDismiss={props.onDismissActionError} />
      ) : null}
    </>
  );
}

// ---------------------------------------------------------------------------
// ConnectorGraph — root export
// ---------------------------------------------------------------------------

// Summary for the single persistent live region (uiux-fix F032, C226):
// announces reload results without re-reading every row.
function catalogAnnouncement(
  capsules: readonly CapsuleListEntry[],
  capsuleSets: readonly CapsuleSetListEntry[],
): string {
  const indexing = capsules.filter((c) => c.lifecycleState === "indexing").length;
  const base = `${capsules.length.toString()} Knowledge Pod${capsules.length === 1 ? "" : "s"}`;
  const setBase = `${capsuleSets.length.toString()} Knowledge Pod Set${
    capsuleSets.length === 1 ? "" : "s"
  }`;
  const catalog = capsuleSets.length > 0 ? `${base}, ${setBase}` : base;
  return indexing > 0 ? `${catalog}, ${indexing.toString()} indexing` : catalog;
}

type DeleteRequest =
  | { readonly kind: "pod"; readonly capsule: CapsuleListEntry }
  | { readonly kind: "collection"; readonly capsuleSet: CapsuleSetListEntry };

function deleteDialogTarget(request: DeleteRequest): DeletePodTarget {
  if (request.kind === "collection")
    return { kind: "collection", name: request.capsuleSet.displayName };
  const documentCount = request.capsule.knowledgePod?.counts?.documentCount;
  return {
    kind: "pod",
    name: request.capsule.displayName,
    ...(documentCount === undefined ? {} : { documentCount }),
  };
}

/** Which dialog or create flow the overview has open; one place owns them all. */
function useOverviewDialogs(): {
  readonly createDialogOpen: boolean;
  readonly setCreateDialogOpen: (open: boolean) => void;
  readonly combineDialogOpen: boolean;
  readonly setCombineDialogOpen: (open: boolean) => void;
  readonly disconnectTarget: CapsuleListEntry | null;
  readonly setDisconnectTarget: (target: CapsuleListEntry | null) => void;
  readonly deleteRequest: DeleteRequest | null;
  readonly setDeleteRequest: (request: DeleteRequest | null) => void;
  readonly jiraCreateRequest: number;
  readonly gitHubCreateRequest: number;
  readonly requestJiraCreate: () => void;
  readonly requestGitHubCreate: () => void;
} {
  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [combineDialogOpen, setCombineDialogOpen] = useState(false);
  // Removing documents is destructive (the link to the files goes, no undo): ask first (C064).
  const [disconnectTarget, setDisconnectTarget] = useState<CapsuleListEntry | null>(null);
  // Deleting a pod or a collection asks once, with its consequences (knowledge-pods.html#delete).
  const [deleteRequest, setDeleteRequest] = useState<DeleteRequest | null>(null);
  // The Jira and GitHub create flows live in their panels; each request opens that flow once.
  const [jiraCreateRequest, setJiraCreateRequest] = useState(0);
  const [gitHubCreateRequest, setGitHubCreateRequest] = useState(0);
  return {
    createDialogOpen,
    setCreateDialogOpen,
    combineDialogOpen,
    setCombineDialogOpen,
    disconnectTarget,
    setDisconnectTarget,
    deleteRequest,
    setDeleteRequest,
    jiraCreateRequest,
    gitHubCreateRequest,
    requestJiraCreate: () => setJiraCreateRequest((value) => value + 1),
    requestGitHubCreate: () => setGitHubCreateRequest((value) => value + 1),
  };
}

type OverviewDialogs = ReturnType<typeof useOverviewDialogs>;
type GraphState = ReturnType<typeof useConnectorGraph>;

function OverviewDialogsHost({
  dialogs,
  graph,
  onCreateCapsule,
}: {
  readonly dialogs: OverviewDialogs;
  readonly graph: GraphState;
  readonly onCreateCapsule: (name: string) => Promise<void>;
}): ReactNode {
  const { disconnectTarget, deleteRequest } = dialogs;
  return (
    <>
      {dialogs.createDialogOpen ? (
        <CreateCapsuleDialog
          busy={graph.creating}
          error={graph.createError}
          onCancel={() => {
            // Abandoning the dialog also drops its error (C230).
            dialogs.setCreateDialogOpen(false);
            graph.clearCreateError();
          }}
          onSubmit={onCreateCapsule}
        />
      ) : null}
      {dialogs.combineDialogOpen ? (
        <CapsuleSetComposeDialog
          capsules={graph.capsules}
          onCancel={() => dialogs.setCombineDialogOpen(false)}
          onCreated={() => {
            dialogs.setCombineDialogOpen(false);
            graph.reload();
          }}
        />
      ) : null}
      {disconnectTarget === null ? null : (
        <DisconnectConfirmDialog
          capsuleName={disconnectTarget.displayName}
          onCancel={() => dialogs.setDisconnectTarget(null)}
          onConfirm={() => {
            graph.handleDisconnect(disconnectTarget.id);
            dialogs.setDisconnectTarget(null);
          }}
        />
      )}
      {deleteRequest === null ? null : (
        <DeletePodDialog
          target={deleteDialogTarget(deleteRequest)}
          onCancel={() => dialogs.setDeleteRequest(null)}
          onConfirm={() => {
            if (deleteRequest.kind === "pod") graph.handleDeleteCapsule(deleteRequest.capsule.id);
            else graph.handleDeleteCapsuleSet(deleteRequest.capsuleSet.id);
            dialogs.setDeleteRequest(null);
          }}
        />
      )}
    </>
  );
}

/** The person's own document pods, the first group of the overview list. */
function OwnPodsGroup({
  graph,
  dialogs,
}: {
  readonly graph: GraphState;
  readonly dialogs: OverviewDialogs;
}): ReactNode {
  const { capsules } = graph;
  return (
    <CapsuleSection
      capsules={capsules}
      isLoading={graph.loadStatus === "loading"}
      actionBusy={graph.actionBusy}
      actionKind={graph.actionKind}
      handlers={{
        onStart: graph.handleStartIndexing,
        onContinue: graph.handleContinue,
        onCancel: graph.handleCancelIndexing,
        onDisconnect: (id) =>
          dialogs.setDisconnectTarget(capsules.find((capsule) => capsule.id === id) ?? null),
        onOpen: graph.handleOpenHealth,
        onDelete: (capsule) => dialogs.setDeleteRequest({ kind: "pod", capsule }),
      }}
    />
  );
}

function OverviewList({
  graph,
  dialogs,
}: {
  readonly graph: GraphState;
  readonly dialogs: OverviewDialogs;
}): ReactNode {
  const t = useTranslate();
  const { capsules, loadStatus } = graph;
  const isLoading = loadStatus === "loading";
  // Jira and GitHub pods load in their own groups; the empty state shows only when no pod of any
  // kind exists.
  const [jiraCount, setJiraCount] = useState(0);
  const [gitHubCount, setGitHubCount] = useState(0);
  const noPods =
    capsules.length === 0 && graph.capsuleSets.length === 0 && jiraCount + gitHubCount === 0;
  return (
    <section
      aria-label={t("localKnowledge.overview.listRegion")}
      aria-busy={isLoading}
      style={{ flex: 1, minHeight: 0, overflowY: "auto" }}
    >
      {!isLoading && noPods && loadStatus !== "error" ? (
        <EmptyState
          creating={graph.creating}
          onCreateCapsule={() => dialogs.setCreateDialogOpen(true)}
        />
      ) : null}
      <div className={noPods ? undefined : podRowStyles.cmpFrame} data-testid="pod-list-frame">
        <OwnPodsGroup graph={graph} dialogs={dialogs} />
        {/* Jira and GitHub pods follow the person's own document pods, each as its own group. */}
        <AtlassianConnectorsPanel
          jiraLive
          createRequest={dialogs.jiraCreateRequest}
          onPodCount={setJiraCount}
        />
        <GitHubPodsPanel createRequest={dialogs.gitHubCreateRequest} onPodCount={setGitHubCount} />
        <CapsuleSetSection
          capsuleSets={graph.capsuleSets}
          podNames={podNamesById(graph.capsules)}
          onDelete={(capsuleSet) => dialogs.setDeleteRequest({ kind: "collection", capsuleSet })}
          deleteBusyId={graph.capsuleSetActionBusy}
        />
      </div>
    </section>
  );
}

function useOverviewRequest(enabled: boolean, returnToOverview: () => void): void {
  const onOverviewRequest = useEffectEvent(returnToOverview);
  useEffect(() => {
    if (!enabled) return;
    const handleRequest = (): void => onOverviewRequest();
    window.addEventListener(LOCAL_KNOWLEDGE_OVERVIEW_REQUESTED_EVENT, handleRequest);
    return (): void => {
      window.removeEventListener(LOCAL_KNOWLEDGE_OVERVIEW_REQUESTED_EVENT, handleRequest);
    };
  }, [enabled]);
}

export function ConnectorGraph(props: ConnectorGraphProps): ReactNode {
  const { onOpenCapsule: externalOpenCapsule, showBackToWorkspace = true } = props;
  const t = useTranslate();
  const [activeCapsuleId, setActiveCapsuleId] = useState<KnowledgeCapsuleId | null>(null);
  const handleOpenCapsule = useCallback(
    (id: KnowledgeCapsuleId): void => {
      try {
        if (externalOpenCapsule !== undefined) externalOpenCapsule(id);
        else setActiveCapsuleId(id);
        // The detail state's admitted fetch owns selection settlement, including failure/staleness.
      } catch (error) {
        reportClientDiagnostic("Knowledge Pod opening failed.", {
          correlationId: correlationIdOf(error) ?? newClientCorrelationId(),
          errorEvidence: clientErrorEvidence(error),
        });
      }
    },
    [externalOpenCapsule],
  );
  const graph = useConnectorGraph({ ...props, onOpenCapsule: handleOpenCapsule });
  const dialogs = useOverviewDialogs();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [overviewRevision, setOverviewRevision] = useState(0);

  function returnToOverview(): void {
    setOverviewRevision((revision) => revision + 1);
    setActiveCapsuleId(null);
    graph.reload();
  }
  useOverviewRequest(externalOpenCapsule === undefined, returnToOverview);

  async function submitCreateCapsule(name: string): Promise<void> {
    let createdId: KnowledgeCapsuleId;
    try {
      createdId = await graph.handleCreateCapsule(name);
    } catch (error) {
      // The state hook surfaces the create error and keeps the dialog available for correction.
      reportClientDiagnostic("Knowledge Pod creation failed.", {
        correlationId: correlationIdOf(error) ?? newClientCorrelationId(),
        errorEvidence: clientErrorEvidence(error),
      });
      return;
    }
    dialogs.setCreateDialogOpen(false);
    handleOpenCapsule(createdId);
  }

  if (activeCapsuleId !== null && externalOpenCapsule === undefined) {
    return (
      <div className={`lk-page ${detailStyles.detailPage}`}>
        <button
          type="button"
          className={`c-back ${detailStyles.backButton}`}
          aria-label={t("localKnowledge.overview.backToPods.aria")}
          onClick={returnToOverview}
        >
          <BackIcon size={14} />
          <span>{t("localKnowledge.overview.backToPods")}</span>
        </button>
        <CapsuleDetail
          capsuleId={activeCapsuleId}
          {...(props.onOpenModelSettings !== undefined
            ? { onOpenModelSettings: props.onOpenModelSettings }
            : {})}
          onDeleted={returnToOverview}
        />
      </div>
    );
  }

  const isLoading = graph.loadStatus === "loading";
  return (
    <div className="lk-page">
      <GraphPageHeader
        creating={graph.creating}
        createDialogOpen={dialogs.createDialogOpen}
        collectionDisabled={isLoading || graph.capsules.length === 0}
        showBackToWorkspace={showBackToWorkspace}
        loadStatus={graph.loadStatus}
        loadError={graph.loadError}
        actionError={graph.actionError}
        createError={graph.createError}
        headingRef={headingRef}
        reload={graph.reload}
        createHandlers={{
          onDocuments: () => dialogs.setCreateDialogOpen(true),
          onJira: dialogs.requestJiraCreate,
          onGitHub: dialogs.requestGitHubCreate,
          onCollection: () => dialogs.setCombineDialogOpen(true),
        }}
        onDismissCreateError={graph.clearCreateError}
        onDismissActionError={graph.clearActionError}
      />
      {/* Compact live region instead of aria-live on the whole list (C226; S6819; #2721). */}
      <output className="visually-hidden" style={NATIVE_BLOCK_STYLE}>
        {!isLoading && graph.loadError === null
          ? catalogAnnouncement(graph.capsules, graph.capsuleSets)
          : null}
      </output>
      {graph.capsuleSetActionError !== null ? (
        <AlertBanner
          failed="action"
          message={graph.capsuleSetActionError}
          onDismiss={graph.clearCapsuleSetActionError}
        />
      ) : null}
      <EmbeddingMigrationPanel
        onPodsChanged={graph.reload}
        overviewRevision={overviewRevision}
        fallbackFocusRef={headingRef}
      />
      <OverviewList graph={graph} dialogs={dialogs} />
      <OverviewDialogsHost dialogs={dialogs} graph={graph} onCreateCapsule={submitCreateCapsule} />
    </div>
  );
}
