"use client";

// The actions of a Knowledge Pod page (design-system/knowledge-pods.html#pod, #create):
// - header: the one next step (Use in chat; Pause while a run is under way; Process now or
//   Continue while the pod is not ready), a quiet Delete through the shared delete dialog, and ⋯
//   (Process changes, Place on canvas);
// - run: the bar and the run card under the header while a run is under way;
// - documents: one Add documents step (add-documents.tsx); processing starts by itself once
//   documents are added and a search model is active;
// - maintenance (Technical details): re-embed, full rebuild, repair failed files.
// Process changes and the maintenance actions use a single "Are you sure?" step; Delete asks once.
//
// Focus trap: Tab/Shift+Tab cycle within the dialog; Escape cancels.
// WCAG: min 30×30 button targets, focus-visible ring, colour tokens for danger text.

import {
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from "react";
import { createPortal } from "react-dom";
import type {
  KnowledgeCapsuleId,
  CapsuleLifecycleState,
  IndexingJobRecord,
} from "@oscharko-dev/keiko-contracts";
import {
  cancelIndexing,
  connectCapsuleSource,
  deleteCapsule,
  fetchCapsuleDetail,
  rebuildCapsuleIndex,
  reembedCapsuleForCurrentModel,
  refreshCapsuleChangedFiles,
  repairCapsuleFailedFiles,
  startIndexing,
} from "@/lib/local-knowledge-api";
import type { CapsuleActionResponse, CapsuleDetail } from "@/lib/local-knowledge-api";
import { useFocusFallback } from "@/app/components/desktop/useFocusFallback";
import { useModalInteractionLock } from "@/app/components/desktop/hooks/useModalInteractionLock";
import {
  NATIVE_DIALOG_STYLE,
  NATIVE_FIELDSET_RESET_STYLE,
} from "@/app/components/desktop/native-element-styles";
import { Icons } from "@/app/components/desktop/Icons";
import { Button } from "@/app/components/desktop/widgets/shared/Button";
import {
  ActionsMenu,
  type ActionsMenuItem,
} from "@/app/components/desktop/widgets/shared/ActionsMenu";
import {
  useLocalKnowledgeTranslate as useTranslate,
  type I18nTranslate,
  type LocalKnowledgeMessageKey,
} from "../local-knowledge-i18n";
import { DeletePodDialog } from "../delete-pod-dialog";
import { failureCause } from "../failure-cause";
import {
  actionFailure,
  formatError,
  runEndedWithoutFailure,
  type ActionFailure,
} from "../format-error";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { bffRequestErrorKind } from "@/lib/http";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import detailStyles from "../capsule-detail.module.css";
import { openInChat, placeOnCanvasItems, podRowStyles } from "../pod-row";
import { AddDocuments } from "./add-documents";
import type { PodRowStateKind } from "../pod-row-state";
import { podKeepsAnswering } from "../pod-run-model";
import { PodErrorNotice } from "../pod-error-notice";
import { pausePodSync, startPodSync, usePodSyncs, type PodSyncProblem } from "../pod-sync";
import { PodSyncNotice, SearchModelHint } from "../pod-sync-notice";
import { runErrorText } from "../run-reason-text";
import { PodRunCard } from "./pod-run-card";

// PascalCase names for the shared glyphs used as JSX components here.
const { trash: TrashIcon } = Icons;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type ActionKind = "delete" | "refresh" | "repair" | "reembed" | "rebuild";
type ProgressActionKind = Exclude<ActionKind, "delete"> | "index";

interface ConfirmState {
  readonly kind: ActionKind;
}

interface ProgressState {
  readonly detail: CapsuleDetail | null;
  readonly startedAt: number;
  readonly now: number;
  readonly pollError: string | null;
  /** Job id the 202 admission named; null while unknown (pre-202, reattach, repository pods). */
  readonly watchedJobId: string | null;
  /** True once this watch has SEEN its run as a running row — the fallback settle gate. */
  readonly observedRunning: boolean;
  /** True when this watch attached to an already-running capsule instead of starting one. */
  readonly reattached: boolean;
  /**
   * Newest job id the DETAIL page knew before the click. A click watch without a pinned 202 id
   * (repository pods) settles on identity difference: a terminal row with ANOTHER id is the new
   * run — even one that finished between two polls without ever being observed running.
   */
  readonly precedingJobId: string | null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function actionTitle(kind: ActionKind, t: I18nTranslate): string {
  if (kind === "reembed") return t("localKnowledge.detail.actions.reembed.title");
  if (kind === "rebuild") return t("localKnowledge.detail.actions.rebuild.title");
  if (kind === "refresh") return t("localKnowledge.detail.actions.refresh.title");
  return t("localKnowledge.detail.actions.repair.title");
}

function actionDescription(kind: ActionKind, t: I18nTranslate): string {
  if (kind === "refresh") {
    return t("localKnowledge.detail.actions.refresh.description");
  }
  if (kind === "reembed") {
    return t("localKnowledge.detail.actions.reembed.description");
  }
  if (kind === "rebuild") {
    return t("localKnowledge.detail.actions.rebuild.description");
  }
  return t("localKnowledge.detail.actions.repair.description");
}

function confirmButtonLabel(kind: ActionKind, t: I18nTranslate): string {
  if (kind === "reembed") return t("localKnowledge.detail.actions.reembed.confirm");
  if (kind === "rebuild") return t("localKnowledge.detail.actions.rebuild.confirm");
  if (kind === "refresh") return t("localKnowledge.detail.actions.refresh.confirm");
  return t("localKnowledge.detail.actions.repair.confirm");
}

interface CapsuleActionImpls {
  readonly deleteCapsuleImpl: typeof deleteCapsule;
  readonly refreshCapsuleImpl: typeof refreshCapsuleChangedFiles;
  readonly reembedCapsuleImpl: typeof reembedCapsuleForCurrentModel;
  readonly rebuildCapsuleImpl: typeof rebuildCapsuleIndex;
  readonly repairCapsuleImpl: typeof repairCapsuleFailedFiles;
}

// Mirrors the actionTitle/actionDescription/confirmButtonLabel dispatch-by-kind shape above,
// but resolves to the API call the confirmed action should run.
function actionRunnerFor(
  kind: ActionKind,
  capsuleId: KnowledgeCapsuleId,
  impls: CapsuleActionImpls,
): () => Promise<CapsuleActionResponse> {
  if (kind === "delete") return () => impls.deleteCapsuleImpl(capsuleId);
  if (kind === "refresh") return () => impls.refreshCapsuleImpl(capsuleId);
  if (kind === "reembed") return () => impls.reembedCapsuleImpl(capsuleId);
  if (kind === "rebuild") return () => impls.rebuildCapsuleImpl(capsuleId);
  return () => impls.repairCapsuleImpl(capsuleId);
}

function formatPercent(value: number): string {
  if (!Number.isFinite(value)) return "0%";
  return `${Math.round(Math.max(0, Math.min(1, value)) * 100).toString()}%`;
}

function completedDocuments(job: CapsuleDetail["indexingJobs"][number] | undefined): number {
  if (job === undefined) return 0;
  return job.processedDocuments + job.failedDocuments + job.skippedDocuments;
}

function progressStyle(value: number): { readonly width: string } {
  return { width: formatPercent(value) };
}

function initialProgressState(
  now = Date.now(),
  reattached = false,
  precedingJobId: string | null = null,
): ProgressState {
  return {
    detail: null,
    startedAt: now,
    now,
    pollError: null,
    watchedJobId: null,
    observedRunning: false,
    reattached,
    precedingJobId,
  };
}

// progressAfter* — pure state transitions for the polling effect below. Kept as small,
// individually testable functions instead of inline ternaries inside the effect closure.

function progressAfterTick(current: ProgressState | null): ProgressState | null {
  return current === null ? current : { ...current, now: Date.now() };
}

function progressAfterFetch(current: ProgressState | null, detail: CapsuleDetail): ProgressState {
  const running = detail.indexingJobs[0]?.status === "running";
  return current === null
    ? { ...initialProgressState(), detail, observedRunning: running }
    : {
        ...current,
        detail,
        now: Date.now(),
        pollError: null,
        observedRunning: current.observedRunning || running,
      };
}

// Threads the job id the 202 admission named into an already-started watch. The click starts
// the watch BEFORE the fetch resolves (the spinner must not wait on the network), so the id
// arrives one state update later.
function progressWithWatchedJob(
  current: ProgressState | null,
  watchedJobId: string | null,
): ProgressState | null {
  return current === null ? current : { ...current, watchedJobId };
}

function progressAfterPollError(
  current: ProgressState | null,
  message: string,
): ProgressState | null {
  return current === null ? current : { ...current, now: Date.now(), pollError: message };
}

// Named module-scope helper (rather than a closure captured inside the effect) so the poll
// effect stays a thin wire-up: create the timer, delegate the fetch/error handling here.
async function pollCapsuleProgress(
  capsuleId: KnowledgeCapsuleId,
  fetchDetail: typeof fetchCapsuleDetail,
  t: I18nTranslate,
  isCancelled: () => boolean,
  setProgress: (updater: (current: ProgressState | null) => ProgressState | null) => void,
): Promise<void> {
  try {
    const detail = await fetchDetail(capsuleId);
    if (isCancelled()) return;
    setProgress((current) => progressAfterFetch(current, detail));
  } catch (error) {
    if (isCancelled()) return;
    setProgress((current) => progressAfterPollError(current, formatError(error, t)));
  }
}

function isProgressActive(progress: ProgressState | null, indexBusy: boolean): boolean {
  return progress !== null && indexBusy;
}

// The start route answers 202 the moment the job is admitted (2026-08 field review: awaiting
// the whole multi-hour run in one fetch decoupled the UI from a still-running job on any
// transport blip). The 2s polling therefore SETTLES the busy state — on IDENTITY, never on a
// wall-clock window (review finding on #3221: browser and server clocks may skew, and a run
// that finished just before the click landed inside the old 5 s grace):
//   1. The id the 202 named settles only the row carrying that id.
//   2. Without an id (repository pods mint theirs inside the refresh flow), the watch must
//      first SEE its run as a running row — a pre-existing terminal row can never settle a
//      freshly admitted job.
//   3. A reattached watch (page load onto lifecycleState "indexing") settles once the polled
//      detail says the capsule is no longer indexing — covering the stale-lifecycle page
//      that would otherwise spin forever over an old terminal row.
function terminalJobOf(progress: ProgressState | null): IndexingJobRecord | undefined {
  const job = progress?.detail?.indexingJobs[0];
  return job === undefined || job.status === "running" ? undefined : job;
}

// Fallback settlement for a watch WITHOUT a pinned job id. A reattached watch settles once the
// capsule stops reporting an in-flight run; a click watch settles on a terminal row whose id
// DIFFERS from the newest row that predated the click (identity, never wall clocks) — covering
// a repository-pod run so fast that no poll ever observed it running.
function fallbackSettledJob(
  progress: ProgressState,
  job: IndexingJobRecord,
): IndexingJobRecord | undefined {
  if (progress.observedRunning) return job;
  if (progress.reattached) {
    const capsuleStillIndexing = progress.detail?.capsule.lifecycleState === "indexing";
    return capsuleStillIndexing ? undefined : job;
  }
  return job.id !== progress.precedingJobId ? job : undefined;
}

function settledJobFor(progress: ProgressState | null): IndexingJobRecord | undefined {
  const job = terminalJobOf(progress);
  if (progress === null || job === undefined) return undefined;
  if (progress.watchedJobId !== null) {
    return job.id === progress.watchedJobId ? job : undefined;
  }
  return fallbackSettledJob(progress, job);
}

// Delete can return affected Knowledge Pod Sets (AUDIT-E1821-001); routes the completion to
// the acknowledgement notice, the caller's onDeleted hook, or the default reload, in that order.
function resolveDeleteCompletion(
  response: CapsuleActionResponse,
  onDeleted: ((response: CapsuleActionResponse) => void) | undefined,
  onActionComplete: () => void,
  onAffectedSets: (response: CapsuleActionResponse) => void,
): void {
  if ((response.affectedCapsuleSetIds?.length ?? 0) > 0) {
    onAffectedSets(response);
    return;
  }
  if (onDeleted !== undefined) {
    onDeleted(response);
    return;
  }
  onActionComplete();
}

// ---------------------------------------------------------------------------
// Focus-trap hook (mirrors GatewaySetupDialog pattern)
// ---------------------------------------------------------------------------

function useFocusTrap(
  dialogRef: React.RefObject<HTMLElement | null>,
  active: boolean,
  onEscape: () => void,
  nextStepRef?: RefObject<HTMLElement | null>,
): void {
  // The confirmed run makes its own trigger inactive: the focus goes to that run's next step.
  const giveBack = useEffectEvent((trigger: HTMLElement | null): void => {
    const inactive = trigger?.matches(":disabled") === true;
    (inactive ? nextStepRef?.current : trigger)?.focus();
  });
  // Remember the element that opened the dialog and give focus back to it when
  // the dialog unmounts — WCAG 2.4.3; mirrors useComposeFocusTrap in
  // capsule-set-compose.tsx (uiux-fix F033, C036). Kept in a separate effect:
  // the keydown effect below re-runs whenever `onEscape` gets a new identity,
  // and restoring focus on every re-render would yank focus out of the form.
  useEffect(() => {
    if (!active) return undefined;
    const trigger = document.activeElement as HTMLElement | null;
    return () => giveBack(trigger);
  }, [active]);

  useEffect(() => {
    if (!active) return undefined;
    const dialog = dialogRef.current;
    if (dialog === null) return undefined;

    // Move focus into the dialog on mount
    const firstFocusable = dialog.querySelector<HTMLElement>(
      "button:not([disabled]),input:not([disabled]),[tabindex]:not([tabindex='-1'])",
    );
    firstFocusable?.focus();

    // Capture the narrowed non-null reference so the inner handler can use it
    // without TypeScript losing the narrowing across the closure boundary.
    const narrowedDialog: HTMLElement = dialog;

    function focusablesIn(root: HTMLElement): readonly HTMLElement[] {
      return Array.from(
        root.querySelectorAll<HTMLElement>(
          "button:not([disabled]),input:not([disabled]),[tabindex]:not([tabindex='-1'])",
        ),
      );
    }

    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape") {
        event.preventDefault();
        onEscape();
        return;
      }
      if (event.key !== "Tab") return;
      const focusables = focusablesIn(narrowedDialog);
      if (focusables.length === 0) {
        // All controls are disabled while busy — keep Tab from escaping
        // behind the backdrop (uiux-fix F033, C036).
        event.preventDefault();
        return;
      }
      const first = focusables[0] as HTMLElement;
      const last = focusables.at(-1) as HTMLElement;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }

    narrowedDialog.addEventListener("keydown", handleKeyDown);
    return () => narrowedDialog.removeEventListener("keydown", handleKeyDown);
  }, [active, dialogRef, onEscape]);
}

// ---------------------------------------------------------------------------
// ConfirmModal
// ---------------------------------------------------------------------------

interface ConfirmModalProps {
  // Delete has its own dialog (DeletePodDialog); this modal confirms the maintenance actions.
  readonly kind: Exclude<ActionKind, "delete">;
  /** Takes the focus when the confirmed run made the button that asked inactive. */
  readonly nextStepRef: RefObject<HTMLButtonElement | null>;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}

// ---------------------------------------------------------------------------
// The header's next step: Pause while a run is under way, Process now or Continue while one is due
// ---------------------------------------------------------------------------

interface NextStepProps {
  readonly nextStepRef: RefObject<HTMLButtonElement | null>;
  readonly indexBusy: boolean;
  readonly pausing: boolean;
  readonly showProcessNow: boolean;
  /** Paused: the next step continues the kept page instead of starting a first run. */
  readonly continueLabel: boolean;
  readonly onIndex: () => void;
  readonly onPause: () => void;
  readonly t: I18nTranslate;
}

/** Pause is always there while a run is under way (knowledge-pods.html#create). */
function PauseButton({
  nextStepRef,
  pausing,
  onPause,
  t,
}: Pick<NextStepProps, "nextStepRef" | "pausing" | "onPause" | "t">): ReactNode {
  return (
    <Button ref={nextStepRef} type="button" variant="ghost" working={pausing} onClick={onPause}>
      {t(pausing ? "localKnowledge.pod.action.pausing" : "localKnowledge.pod.action.pause")}
    </Button>
  );
}

function ProcessNowButton({
  nextStepRef,
  continueLabel,
  onIndex,
  t,
}: Pick<NextStepProps, "nextStepRef" | "continueLabel" | "onIndex" | "t">): ReactNode {
  return (
    <Button
      ref={nextStepRef}
      type="button"
      variant="primary"
      {...(continueLabel
        ? {}
        : {
            "aria-label": t("localKnowledge.detail.actions.index.aria"),
            title: t("localKnowledge.detail.help.indexNow"),
          })}
      onClick={onIndex}
    >
      {continueLabel
        ? t("localKnowledge.pod.action.continue")
        : t("localKnowledge.detail.actions.index.button")}
    </Button>
  );
}

/** The run under the header, and what the last sync of a pod that only a sync fills left to say. */
function RunPart(
  part: Pick<PartProps, "props" | "run" | "progress" | "sync" | "nextStepRef">,
): ReactNode {
  return (
    <>
      <RunState run={part.run} progress={part.progress} />
      <SyncProblem {...part} />
    </>
  );
}

/** The run's bar and card while it runs, and a run that could not start. */
function RunState({ run, progress }: Pick<PartProps, "run" | "progress">): ReactNode {
  if (run.indexError !== null) {
    return <PodErrorNotice failed="processing" {...run.indexError} />;
  }
  if (!run.indexBusy || progress === null) return null;
  return (
    <>
      {run.pauseError === null ? null : <PodErrorNotice failed="pause" message={run.pauseError} />}
      <PodRunCard detail={progress.detail} now={progress.now} />
    </>
  );
}

function SyncProblem({
  props,
  sync,
  nextStepRef,
}: Pick<PartProps, "props" | "sync" | "nextStepRef">): ReactNode {
  if (sync?.problem === undefined) return null;
  if (sync.problem.kind === "no-model" && props.searchModelAvailable === false) return null;
  return (
    <PodSyncNotice
      capsuleId={props.capsuleId}
      name={props.capsuleDisplayName}
      problem={sync.problem}
      onOpenModelSettings={props.onOpenModelSettings}
      onClosed={() => nextStepRef.current?.focus()}
    />
  );
}

// ---------------------------------------------------------------------------
// Maintenance — Technical details › Maintenance (re-embed, rebuild, repair)
// ---------------------------------------------------------------------------

interface MaintenanceActionsGroupProps {
  readonly capsuleDisplayName: string;
  readonly showSourceActions: boolean;
  readonly reembedRecommended: boolean;
  readonly contextualRebuildRequired: boolean;
  readonly actionDisabled: boolean;
  readonly onAction: (kind: ActionKind) => void;
  readonly t: I18nTranslate;
}

const MAINTENANCE_BUTTONS: readonly {
  readonly kind: "reembed" | "rebuild" | "repair";
  readonly label: LocalKnowledgeMessageKey;
  readonly aria: LocalKnowledgeMessageKey;
  readonly help: LocalKnowledgeMessageKey;
}[] = [
  {
    kind: "reembed",
    label: "localKnowledge.detail.actions.reembed.button",
    aria: "localKnowledge.detail.actions.reembed.aria",
    help: "localKnowledge.detail.help.actionReembed",
  },
  {
    kind: "rebuild",
    label: "localKnowledge.detail.actions.rebuild.button",
    aria: "localKnowledge.detail.actions.rebuild.aria",
    help: "localKnowledge.detail.help.actionRebuild",
  },
  {
    kind: "repair",
    label: "localKnowledge.detail.actions.repair.button",
    aria: "localKnowledge.detail.actions.repair.aria",
    help: "localKnowledge.detail.help.actionRepair",
  },
];

function recommendedFor(kind: ActionKind, props: MaintenanceActionsGroupProps): boolean {
  if (kind === "reembed") return props.reembedRecommended;
  if (kind === "rebuild") return props.contextualRebuildRequired;
  return false;
}

function MaintenanceActionsGroup(props: MaintenanceActionsGroupProps): ReactNode {
  const { capsuleDisplayName, t } = props;
  const shown = MAINTENANCE_BUTTONS.filter(
    (button) => button.kind === "repair" || props.showSourceActions,
  );
  return (
    <fieldset
      aria-label={t("localKnowledge.detail.actions.group", { name: capsuleDisplayName })}
      className="lkd-actions-group"
      style={NATIVE_FIELDSET_RESET_STYLE}
    >
      {shown.map((button) => (
        <Button
          key={button.kind}
          type="button"
          variant="ghost"
          className={podRowStyles.cmpMaintenanceAction}
          data-recommended={recommendedFor(button.kind, props) ? "true" : "false"}
          aria-label={t(button.aria, { name: capsuleDisplayName })}
          title={t(button.help)}
          disabled={props.actionDisabled}
          onClick={() => props.onAction(button.kind)}
        >
          {t(button.label)}
        </Button>
      ))}
    </fieldset>
  );
}

// ---------------------------------------------------------------------------
// HeaderActions — Use in chat, Delete, ⋯ (knowledge-pods.html#pod)
// ---------------------------------------------------------------------------

/** The sync of a pod that only Jira or Confluence fills. */
interface PodSyncStep {
  readonly running: boolean;
  readonly canPause: boolean;
  readonly pausing: boolean;
  readonly problem: PodSyncProblem | undefined;
  readonly start: () => void;
  readonly pause: () => void;
}

interface HeaderActionsProps {
  readonly capsuleId: KnowledgeCapsuleId;
  readonly capsuleDisplayName: string;
  readonly lifecycleState: CapsuleLifecycleState;
  readonly hasDocuments: boolean;
  /** Ready: processed with the active search model, so it answers questions. */
  readonly canAnswer: boolean;
  readonly next: NextStepProps;
  /** Present for a pod that has no folder to process: the sync takes the place of every run. */
  readonly sync: PodSyncStep | undefined;
  readonly actionDisabled: boolean;
  readonly deleteDisabled: boolean;
  readonly onAction: (kind: ActionKind) => void;
  readonly t: I18nTranslate;
}

function headerMenuItems(props: HeaderActionsProps): readonly ActionsMenuItem[] {
  const { t } = props;
  const payload = {
    kind: "capsule" as const,
    id: props.capsuleId,
    label: props.capsuleDisplayName,
    lifecycleState: props.lifecycleState,
  };
  const items: ActionsMenuItem[] = [];
  if (props.hasDocuments) {
    items.push({
      key: "refresh",
      ...(props.sync === undefined
        ? {
            label: t("localKnowledge.pod.menu.processChanges"),
            ariaLabel: t("localKnowledge.detail.actions.refresh.aria", {
              name: props.capsuleDisplayName,
            }),
          }
        : { label: t("localKnowledge.pod.action.sync") }),
      ...(props.actionDisabled ? { disabled: true } : {}),
      onSelect: () => props.onAction("refresh"),
    });
  }
  return [...items, ...placeOnCanvasItems(payload, t("localKnowledge.pod.menu.placeOnCanvas"))];
}

function useInChatReasonKey(
  lifecycleState: CapsuleLifecycleState,
  next: HeaderActionsProps["next"],
): LocalKnowledgeMessageKey {
  if (lifecycleState !== "indexing") return "localKnowledge.pod.useInChat.notReady";
  // The indexing lifecycle whose next step is Continue is a run a restart cut off.
  return next.continueLabel && !next.indexBusy
    ? "localKnowledge.pod.useInChat.interrupted"
    : "localKnowledge.pod.useInChat.processing";
}

/**
 * Use in chat is the primary step only while the pod answers questions. Before that (processing,
 * paused, failed, a changed search model) it stays in place, quiet and inactive, and a line under
 * the buttons says why. The line is also the button's description, never a tooltip alone: touch and
 * screen readers get the reason too.
 */
function UseInChatButton(
  props: Pick<
    HeaderActionsProps,
    "t" | "capsuleDisplayName" | "capsuleId" | "lifecycleState" | "canAnswer" | "next"
  > & {
    readonly quiet?: boolean;
    readonly buttonRef?: RefObject<HTMLButtonElement | null> | undefined;
  },
): ReactNode {
  const { t, capsuleDisplayName: name } = props;
  const reasonId = useId();
  const reasonKey = useInChatReasonKey(props.lifecycleState, props.next);
  return (
    <>
      <Button
        ref={props.buttonRef}
        type="button"
        variant={props.canAnswer && props.quiet !== true ? "primary" : "ghost"}
        aria-label={t("localKnowledge.pod.action.named", {
          action: t("localKnowledge.pod.action.useInChat"),
          name,
        })}
        aria-disabled={props.canAnswer ? undefined : true}
        aria-describedby={props.canAnswer ? undefined : reasonId}
        onClick={() => {
          if (!props.canAnswer) return;
          openInChat({
            kind: "capsule",
            id: props.capsuleId,
            label: name,
            lifecycleState: props.lifecycleState,
          });
        }}
      >
        {t("localKnowledge.pod.action.useInChat")}
      </Button>
      {props.canAnswer ? null : (
        <p id={reasonId} className={podRowStyles.cmpInactiveReason}>
          {t(reasonKey)}
        </p>
      )}
    </>
  );
}

/** The step of a pod that only a sync fills; a pod that still answers offers the chat beside it. */
function SyncStep({
  sync,
  ...props
}: HeaderActionsProps & { readonly sync: PodSyncStep }): ReactNode {
  const { t } = props;
  const syncLabel = sync.running
    ? "localKnowledge.pod.action.syncing"
    : "localKnowledge.pod.action.sync";
  const pauseLabel = sync.pausing
    ? "localKnowledge.pod.action.pausing"
    : "localKnowledge.pod.action.pause";
  const label = t(sync.canPause ? pauseLabel : syncLabel);
  return (
    <Button
      ref={props.next.nextStepRef}
      type="button"
      variant="primary"
      aria-label={t("localKnowledge.pod.action.named", {
        action: label,
        name: props.capsuleDisplayName,
      })}
      working={sync.pausing || (sync.running && !sync.canPause)}
      onClick={sync.canPause ? sync.pause : sync.start}
    >
      {label}
    </Button>
  );
}

function ProcessingStep(props: HeaderActionsProps): ReactNode {
  const { next, sync } = props;
  if (sync !== undefined) {
    return sync.running || next.showProcessNow ? <SyncStep {...props} sync={sync} /> : null;
  }
  if (next.indexBusy) return <PauseButton {...next} />;
  return next.showProcessNow ? <ProcessNowButton {...next} /> : null;
}

function HeaderNextStep(props: HeaderActionsProps): ReactNode {
  const { next, sync } = props;
  const processing = next.indexBusy || next.showProcessNow || sync?.running === true;
  const buttonRef = !processing && sync !== undefined ? next.nextStepRef : undefined;
  return (
    <>
      <ProcessingStep {...props} />
      {props.hasDocuments || next.indexBusy ? (
        <UseInChatButton {...props} quiet={processing} buttonRef={buttonRef} />
      ) : null}
    </>
  );
}

function HeaderActions(props: HeaderActionsProps): ReactNode {
  const { t, capsuleDisplayName: name } = props;
  // Process now, Pause and Use in chat take each other's place: the focus stays on that place.
  const focus = useFocusFallback<HTMLDivElement>();
  return (
    <div {...focus} className={`${podRowStyles.cmpPodActions} ${podRowStyles.cmpHeaderActions}`}>
      <HeaderNextStep {...props} />
      <Button
        type="button"
        variant="ghost"
        className={podRowStyles.cmpQuietDestructive}
        aria-label={t("localKnowledge.detail.actions.delete.aria", { name })}
        title={t("localKnowledge.detail.help.actionDelete")}
        disabled={props.deleteDisabled}
        onClick={() => props.onAction("delete")}
      >
        <TrashIcon size={14} />
        <span>{t("common.delete")}</span>
      </Button>
      <ActionsMenu
        label={t("localKnowledge.pod.action.more", { name })}
        items={headerMenuItems(props)}
        dotsSize="md"
        disabled={false}
      />
    </div>
  );
}

function ConfirmModal({ kind, nextStepRef, onConfirm, onCancel }: ConfirmModalProps): ReactNode {
  const t = useTranslate();
  const dialogRef = useRef<HTMLDialogElement>(null);
  useModalInteractionLock();
  useFocusTrap(dialogRef, true, onCancel, nextStepRef);

  const titleId = "lkd-confirm-title";
  const descId = "lkd-confirm-desc";

  return createPortal(
    <>
      {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- pointer-only backdrop dismissal is additive; Escape and explicit Cancel provide keyboard dismissal. */}
      <div
        className="dlg-overlay in"
        onClick={(e) => {
          if (e.target === e.currentTarget) onCancel();
        }}
      >
        {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- native dialog owns the modal semantics and receives the established focus trap. */}
        <dialog
          ref={dialogRef}
          open
          aria-modal="true"
          aria-labelledby={titleId}
          aria-describedby={descId}
          className="dlg"
          tabIndex={-1}
          style={NATIVE_DIALOG_STYLE}
        >
          <div className="dlg-head">
            <div className="dlg-htext">
              <div id={titleId} className="dlg-title">
                {actionTitle(kind, t)}
              </div>
              <div id={descId} className="dlg-sub">
                {actionDescription(kind, t)}
              </div>
            </div>
          </div>

          <div className="dlg-foot">
            <Button variant="ghost" onClick={onCancel}>
              {t("common.cancel")}
            </Button>
            {/* Maintenance keeps every document: a neutral primary, red stays for data loss. */}
            <Button variant="primary" onClick={onConfirm}>
              {confirmButtonLabel(kind, t)}
            </Button>
          </div>
        </dialog>
      </div>
    </>,
    document.body,
  );
}

// ---------------------------------------------------------------------------
// AffectedSetsNotice — AUDIT-E1821-001: deleting a capsule that belongs to one or
// more Knowledge Pod Sets cascades the membership row out silently. The delete
// response already carries affectedCapsuleSetIds; this surfaces it as a visible,
// must-acknowledge notice before navigating away, instead of discarding it.
// ---------------------------------------------------------------------------

function AffectedSetsNotice({
  affectedCapsuleSetCount,
  onContinue,
}: {
  readonly affectedCapsuleSetCount: number;
  readonly onContinue: () => void;
}): ReactNode {
  const t = useTranslate();
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalInteractionLock();
  useFocusTrap(dialogRef, true, onContinue);

  const titleId = "lkd-affected-sets-title";
  const descId = "lkd-affected-sets-desc";

  return createPortal(
    // This scrim carries no interaction, so the ordinary non-semantic <div> is sufficient.
    <div className="dlg-overlay in">
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        className="dlg"
        tabIndex={-1}
      >
        <div className="dlg-head">
          <div className="dlg-htext">
            <div id={titleId} className="dlg-title">
              {t("localKnowledge.detail.deleteAffectedSets.title")}
            </div>
            <div id={descId} className="dlg-sub">
              {t(
                affectedCapsuleSetCount === 1
                  ? "localKnowledge.detail.deleteAffectedSets.description.one"
                  : "localKnowledge.detail.deleteAffectedSets.description.many",
                { count: affectedCapsuleSetCount },
              )}
            </div>
          </div>
        </div>
        <div className="dlg-foot">
          <Button variant="ghost" onClick={onContinue}>
            {t("common.continue")}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

// ---------------------------------------------------------------------------
// CapsuleActions — root export
// ---------------------------------------------------------------------------

export interface CapsuleActionsProps {
  readonly capsuleId: KnowledgeCapsuleId;
  readonly capsuleDisplayName: string;
  readonly sourceCount: number;
  /** The source list rendered by the page after its latest successful read. */
  readonly sourceSnapshot?: CapsuleDetail["sources"];
  readonly lifecycleState: CapsuleLifecycleState;
  /** The connection of a pod that only a sync fills: every run of the page is then that sync. */
  readonly connectorAuthRef?: string | undefined;
  /**
   * The pod's one state as the list row reads it. Decides whether the pod can answer (Use in chat
   * is primary only then) and whether the next step is Continue. Absent: derived from the
   * lifecycle alone, as before.
   */
  readonly podStateKind?: PodRowStateKind;
  /** The pod is processed again and still answers from its index, as the server reports it. */
  readonly documentCount?: number | undefined;
  readonly answersWhileIndexing?: boolean;
  readonly vectorCompatible?: boolean;
  readonly contextualRebuildRequired?: boolean;
  /** False when no search (embedding) model is active: adding documents then starts nothing. */
  readonly searchModelAvailable?: boolean;
  /** Opens Settings › Models; absent where no workspace can open it. */
  readonly onOpenModelSettings?: () => void;
  readonly onActionComplete: () => void;
  readonly onDeleted?: (response: CapsuleActionResponse) => void;
  /** What the delete dialog can name: the one place the pod's files live. */
  readonly deleteDetails?: { readonly location?: string };
  /** Places the parts on the pod page; the default stacks them in one section. */
  readonly layout?: (parts: CapsuleActionsParts) => ReactNode;
  // Injectable seams for tests
  readonly connectCapsuleSourceImpl?: typeof connectCapsuleSource;
  readonly deleteCapsuleImpl?: typeof deleteCapsule;
  readonly refreshCapsuleImpl?: typeof refreshCapsuleChangedFiles;
  readonly repairCapsuleImpl?: typeof repairCapsuleFailedFiles;
  readonly reembedCapsuleImpl?: typeof reembedCapsuleForCurrentModel;
  readonly rebuildCapsuleImpl?: typeof rebuildCapsuleIndex;
  readonly startIndexingImpl?: typeof startIndexing;
  readonly cancelIndexingImpl?: typeof cancelIndexing;
  readonly fetchCapsuleDetailImpl?: typeof fetchCapsuleDetail;
  /** Poll cadence for in-flight runs; injectable so tests drive the loop without real 2s waits. */
  readonly pollIntervalMs?: number;
  /** Newest indexing-job id the detail page currently shows; anchors id-difference settlement. */
  readonly latestJobId?: string;
  /**
   * The pod reads "indexing" only because Keiko was closed mid-run and the server can continue it:
   * nothing runs, so the page does not watch a run until Continue starts one.
   */
  readonly interrupted?: boolean;
}

/** The pieces the pod page places: header actions, the documents step, maintenance, dialogs. */
export interface CapsuleActionsParts {
  readonly nextStepRef: RefObject<HTMLButtonElement | null>;
  readonly headerActions: ReactNode;
  /** The run under the header: bar, run card and note while it runs; empty at rest. */
  readonly run: ReactNode;
  readonly documents: ReactNode;
  readonly maintenance: ReactNode;
  readonly dialogs: ReactNode;
  /** Opens one of the confirmed actions (the partly-read hint's Try again asks for "repair"). */
  readonly requestAction: (kind: "repair" | "refresh") => void;
  readonly actionDisabled: boolean;
  /** The detail the run's 2 s poll last read, so the page header counts along; null at rest. */
  readonly liveDetail: CapsuleDetail | null;
}

function DefaultLayout(parts: CapsuleActionsParts): ReactNode {
  return (
    <section className={`lkd-tools ${detailStyles.sourceSetup}`}>
      {parts.headerActions}
      {parts.run}
      {parts.documents}
      {parts.maintenance}
      {parts.dialogs}
    </section>
  );
}

// The detached processing run: started, watched through the 2 s polling, paused, settled from the
// persisted job row.
/** One progress state shared by the processing run and the confirmed maintenance actions. */
interface SharedProgress {
  readonly progress: ProgressState | null;
  readonly setProgress: Dispatch<SetStateAction<ProgressState | null>>;
}

interface ProcessingRun {
  readonly indexBusy: boolean;
  readonly pausing: boolean;
  readonly indexError: ActionFailure | null;
  /** Pause was not accepted: the run goes on and stays on screen. */
  readonly pauseError: string | null;
  readonly start: () => Promise<void>;
  readonly pause: () => Promise<void>;
  /** A confirmed maintenance run: the page shows it like any run, with Pause, never a modal. */
  readonly follow: (runner: () => Promise<unknown>) => Promise<void>;
}

// The one-second clock and the 2 s poll of the capsule detail while a run is watched.
function useProgressPolling(
  props: CapsuleActionsProps,
  progressActive: boolean,
  setProgress: Dispatch<SetStateAction<ProgressState | null>>,
): void {
  const t = useTranslate();
  const { capsuleId } = props;
  const fetchDetail = props.fetchCapsuleDetailImpl ?? fetchCapsuleDetail;
  const pollIntervalMs = props.pollIntervalMs ?? 2_000;

  useEffect(() => {
    if (!progressActive) return undefined;
    const tick = window.setInterval(() => {
      setProgress(progressAfterTick);
    }, 1_000);
    return (): void => window.clearInterval(tick);
  }, [progressActive, setProgress]);

  useEffect(() => {
    if (!progressActive) return undefined;
    let cancelled = false;
    void pollCapsuleProgress(capsuleId, fetchDetail, t, () => cancelled, setProgress);
    const timer = window.setInterval(() => {
      void pollCapsuleProgress(capsuleId, fetchDetail, t, () => cancelled, setProgress);
    }, pollIntervalMs);
    return (): void => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [capsuleId, fetchDetail, pollIntervalMs, progressActive, t, setProgress]);
}

interface RunSettlement {
  readonly indexBusy: boolean;
  readonly setIndexBusy: (busy: boolean) => void;
  readonly progress: ProgressState | null;
  readonly setProgress: Dispatch<SetStateAction<ProgressState | null>>;
  readonly setPausing: (pausing: boolean) => void;
  readonly setRunFailure: (message: string | null) => void;
  readonly setPauseError: (message: string | null) => void;
  /** Every run starts without the messages of the run before it, however the page learned of it. */
  readonly clearRunMessages: () => void;
}

// Settle the detached run: the persisted job row is the source of truth, so the polling — not the
// start fetch — decides when processing is over, surfaces a failed run, and refreshes. After a
// page reload a capsule mid-run shows its live progress and Pause again.
function useRunSettlement(props: CapsuleActionsProps, state: RunSettlement): void {
  const t = useTranslate();
  const { indexBusy, progress } = state;
  useEffect(() => {
    if (!indexBusy) return;
    const job = settledJobFor(progress);
    if (job === undefined) return;
    state.setIndexBusy(false);
    state.setPausing(false);
    state.setPauseError(null);
    state.setProgress(null);
    // A changed search model has its one amber notice on the page; a second, red one says less.
    if (job.status === "failed" && failureCause(job.lastError?.code) !== "search-model-changed") {
      state.setRunFailure(runErrorText(job.lastError?.code, t));
    }
    props.onActionComplete();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- onActionComplete is a stable page callback; re-running on its identity would re-settle the same terminal job.
  }, [indexBusy, progress, t]);

  useEffect(() => {
    if (props.lifecycleState !== "indexing" || props.interrupted === true || indexBusy) return;
    // How the run before ended, or a pause answer that came late, does not belong to this one.
    state.clearRunMessages();
    state.setProgress((current) => current ?? initialProgressState(Date.now(), true));
    state.setIndexBusy(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- attach exactly when the capsule reports an in-flight run; indexBusy is read for idempotence, not as a trigger.
  }, [props.lifecycleState, props.interrupted]);
}

function useProcessingRun(props: CapsuleActionsProps, shared: SharedProgress): ProcessingRun {
  const t = useTranslate();
  const { capsuleId } = props;
  const { progress, setProgress } = shared;
  const runGeneration = useRef(0);
  const [indexBusy, setIndexBusy] = useState(false);
  const [pausing, setPausing] = useState(false);
  const [indexError, setIndexError] = useState<ActionFailure | null>(null);
  const [pauseError, setPauseError] = useState<string | null>(null);
  const [runFailure, setRunFailure] = useState<string | null>(null);
  const progressActive = isProgressActive(progress, indexBusy);
  useProgressPolling(props, progressActive, setProgress);
  useRunSettlement(props, {
    indexBusy,
    setIndexBusy,
    progress,
    setProgress,
    setPausing,
    setRunFailure,
    setPauseError,
    clearRunMessages,
  });

  function clearRunMessages(): void {
    runGeneration.current += 1;
    setPausing(false);
    setIndexError(null);
    setRunFailure(null);
    setPauseError(null);
  }

  async function start(): Promise<void> {
    if (indexBusy) return;
    setProgress(initialProgressState(Date.now(), false, props.latestJobId ?? null));
    setIndexBusy(true);
    clearRunMessages();
    const generation = runGeneration.current;
    try {
      // 202: the job is admitted and runs server-side; the polling settles the busy state.
      const response = await (props.startIndexingImpl ?? startIndexing)(capsuleId);
      if (runGeneration.current !== generation) return;
      setProgress((current) => progressWithWatchedJob(current, response.jobId ?? null));
    } catch (error) {
      if (runGeneration.current !== generation) return;
      setIndexError(actionFailure(error, t));
      setProgress(null);
      setIndexBusy(false);
    }
  }

  async function pause(): Promise<void> {
    if (pausing) return;
    const generation = runGeneration.current;
    setPausing(true);
    setPauseError(null);
    try {
      // The polling settles the run once its row says it was cancelled.
      await (props.cancelIndexingImpl ?? cancelIndexing)(capsuleId);
    } catch (error) {
      if (runGeneration.current !== generation) return;
      setPauseError(formatError(error, t));
      setPausing(false);
    }
  }

  // The maintenance routes answer only when their run has ended, so the request is followed in the
  // background while the polling shows the run. Only the server's answer says that a run ended without
  // a failure; a pressed Pause may still be unanswered or refused, so it never hides how it failed.
  async function follow(runner: () => Promise<unknown>): Promise<void> {
    if (indexBusy) return;
    setProgress(initialProgressState(Date.now(), false, props.latestJobId ?? null));
    setIndexBusy(true);
    clearRunMessages();
    const generation = runGeneration.current;
    try {
      await runner();
    } catch (error) {
      if (!runEndedWithoutFailure(error)) {
        const refusal = actionFailure(error, t);
        if (refusal.syncRequired !== true)
          reportClientDiagnostic("Knowledge Pod maintenance run failed.", {
            correlationId: correlationIdOf(error) ?? newClientCorrelationId(),
            errorKind: bffRequestErrorKind(error),
            errorEvidence: clientErrorEvidence(error),
          });
        if (runGeneration.current === generation) setIndexError(refusal);
      }
    }
    if (runGeneration.current !== generation) return;
    setProgress(null);
    setIndexBusy(false);
    setPausing(false);
    props.onActionComplete();
  }

  // A pod in error says why its run failed in the page's own notice; a second alert says nothing new.
  const shownFailure =
    props.lifecycleState === "error" || runFailure === null
      ? null
      : { message: runFailure, waits: false };
  return {
    indexBusy,
    pausing,
    indexError: indexError ?? shownFailure,
    pauseError: indexBusy ? pauseError : null,
    start,
    pause,
    follow,
  };
}

interface AddedDocuments {
  readonly addedSource: string | null;
  readonly handleAdded: (label: string) => void;
  readonly handleAddStart: () => void;
  readonly showSearchModelHint: boolean;
}

// The next step takes focus once per add. The receipt is visible while the page still has
// the previous source list. A repeated add can bring in a fresh list without changing the count.
function useAddFocus(
  { sourceCount, sourceSnapshot }: Pick<CapsuleActionsProps, "sourceCount" | "sourceSnapshot">,
  generation: number,
  focusOnceRef: RefObject<boolean>,
  nextStepRef: RefObject<HTMLButtonElement | null>,
  clearAdded: () => void,
): void {
  useEffect(() => {
    if (!focusOnceRef.current || sourceCount === 0) return;
    focusOnceRef.current = false;
    nextStepRef.current?.focus();
  }, [generation, sourceCount, nextStepRef, focusOnceRef]);

  const previous = useRef({ sourceCount, sourceSnapshot });
  useEffect(() => {
    if (
      sourceCount !== previous.current.sourceCount ||
      sourceSnapshot !== previous.current.sourceSnapshot
    ) {
      clearAdded();
    }
    if (sourceCount < previous.current.sourceCount) focusOnceRef.current = false;
    previous.current = { sourceCount, sourceSnapshot };
  }, [sourceCount, sourceSnapshot, clearAdded, focusOnceRef]);
}

// What happens after documents were added: processing starts by itself when a search model is
// active; otherwise the calm hint says what is missing. The confirmation belongs to one add.
function useAddedDocuments(
  props: CapsuleActionsProps,
  startProcessing: () => Promise<void>,
  nextStepRef: RefObject<HTMLButtonElement | null>,
): AddedDocuments {
  const [addedSource, setAddedSource] = useState<string | null>(null);
  const [searchModelHint, setSearchModelHint] = useState(false);
  const focusOnceRef = useRef(false);
  const [generation, setGeneration] = useState(0);
  const searchModelAvailable = props.searchModelAvailable ?? true;
  const clearAdded = useCallback((): void => setAddedSource(null), []);
  useAddFocus(props, generation, focusOnceRef, nextStepRef, clearAdded);

  function handleAdded(label: string): void {
    setAddedSource(label.trim() === "" ? null : label);
    focusOnceRef.current = true;
    setGeneration((value) => value + 1);
    props.onActionComplete();
    setSearchModelHint(!searchModelAvailable);
    if (searchModelAvailable) void startProcessing();
  }

  function handleAddStart(): void {
    setAddedSource(null);
    focusOnceRef.current = false;
  }

  const canReadSource = props.sourceCount > 0 || props.connectorAuthRef !== undefined;
  const showSearchModelHint = !searchModelAvailable && (searchModelHint || canReadSource);
  return { addedSource, handleAdded, handleAddStart, showSearchModelHint };
}

interface ConfirmedActions {
  readonly confirm: ConfirmState | null;
  readonly busy: boolean;
  readonly actionError: string | null;
  readonly pendingDeleteResponse: CapsuleActionResponse | null;
  readonly open: (kind: ActionKind) => void;
  readonly cancel: () => void;
  readonly confirmCurrent: () => void;
  readonly continueAfterDelete: () => void;
}

function actionImplsFrom(props: CapsuleActionsProps): CapsuleActionImpls {
  return {
    deleteCapsuleImpl: props.deleteCapsuleImpl ?? deleteCapsule,
    refreshCapsuleImpl: props.refreshCapsuleImpl ?? refreshCapsuleChangedFiles,
    reembedCapsuleImpl: props.reembedCapsuleImpl ?? reembedCapsuleForCurrentModel,
    rebuildCapsuleImpl: props.rebuildCapsuleImpl ?? rebuildCapsuleIndex,
    repairCapsuleImpl: props.repairCapsuleImpl ?? repairCapsuleFailedFiles,
  };
}

interface ConfirmedActionSetters {
  readonly t: I18nTranslate;
  readonly setBusy: (busy: boolean) => void;
  readonly setConfirm: (confirm: ConfirmState | null) => void;
  readonly setActionError: (error: string | null) => void;
  readonly setPendingDeleteResponse: (response: CapsuleActionResponse | null) => void;
}

async function runDelete(props: CapsuleActionsProps, set: ConfirmedActionSetters): Promise<void> {
  set.setBusy(true);
  set.setActionError(null);
  try {
    const response = await actionImplsFrom(props).deleteCapsuleImpl(props.capsuleId);
    set.setConfirm(null);
    resolveDeleteCompletion(
      response,
      props.onDeleted,
      props.onActionComplete,
      set.setPendingDeleteResponse,
    );
  } catch (error) {
    set.setActionError(formatError(error, set.t));
  } finally {
    set.setBusy(false);
  }
}

// The confirmed actions (maintenance, Process changes, delete) and their dialogs.
function useConfirmedActions(
  props: CapsuleActionsProps,
  followRun: RefObject<ProcessingRun["follow"] | null>,
): ConfirmedActions {
  const t = useTranslate();
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  // AUDIT-E1821-001: delayed onDeleted — when the delete response reports affected
  // Knowledge Pod Sets, hold navigation until the user acknowledges the notice.
  const [pendingDeleteResponse, setPendingDeleteResponse] = useState<CapsuleActionResponse | null>(
    null,
  );
  const setters = { t, setBusy, setConfirm, setActionError, setPendingDeleteResponse };

  function open(kind: ActionKind): void {
    setActionError(null);
    setConfirm({ kind });
  }

  function cancel(): void {
    if (busy) return;
    setConfirm(null);
    setActionError(null);
  }

  function confirmCurrent(): void {
    if (confirm === null || busy) return;
    if (confirm.kind === "delete") {
      void runDelete(props, setters);
      return;
    }
    setConfirm(null);
    void followRun.current?.(
      actionRunnerFor(confirm.kind, props.capsuleId, actionImplsFrom(props)),
    );
  }

  function continueAfterDelete(): void {
    if (pendingDeleteResponse === null) return;
    setPendingDeleteResponse(null);
    if (props.onDeleted !== undefined) props.onDeleted(pendingDeleteResponse);
    else props.onActionComplete();
  }

  const handlers = { open, cancel, confirmCurrent, continueAfterDelete };
  return { confirm, busy, actionError, pendingDeleteResponse, ...handlers };
}

/** The page's side of the sync; undefined for a pod with documents of its own to process. */
function usePodSyncStep(props: CapsuleActionsProps): PodSyncStep | undefined {
  const { capsuleId, connectorAuthRef } = props;
  const syncs = usePodSyncs(props.onActionComplete);
  if (connectorAuthRef === undefined) return undefined;
  return {
    running: syncs.running.has(capsuleId),
    canPause: syncs.running.get(capsuleId) !== undefined,
    pausing: syncs.pausing.has(capsuleId),
    problem: syncs.problems.get(capsuleId),
    start: () => void startPodSync(capsuleId, connectorAuthRef),
    pause: () => void pausePodSync(capsuleId),
  };
}

/** Process changes, Try again and the maintenance runs all read the pod's folder; Delete does not. */
function withSyncForRuns(
  actions: ConfirmedActions,
  sync: PodSyncStep | undefined,
): ConfirmedActions {
  if (sync === undefined) return actions;
  return {
    ...actions,
    open: (kind) => (kind === "delete" ? actions.open(kind) : sync.start()),
  };
}

interface PartProps {
  readonly props: CapsuleActionsProps;
  readonly actions: ConfirmedActions;
  readonly run: ProcessingRun;
  readonly progress: ProgressState | null;
  /** Present for a pod that only a sync fills. */
  readonly sync: PodSyncStep | undefined;
  readonly actionDisabled: boolean;
  /** The header's next step, which takes focus once after documents were added. */
  readonly nextStepRef: RefObject<HTMLButtonElement | null>;
}

function DocumentsPart({
  part: { props, run, actionDisabled, nextStepRef },
  processing,
}: {
  readonly part: PartProps;
  readonly processing: boolean;
}): ReactNode {
  const t = useTranslate();
  const added = useAddedDocuments(props, run.start, nextStepRef);
  const needsInitialDocuments = props.sourceCount === 0 && props.connectorAuthRef === undefined;
  const connectOverride =
    props.connectCapsuleSourceImpl === undefined
      ? {}
      : { connectImpl: props.connectCapsuleSourceImpl };
  return (
    <>
      {!processing ? (
        <AddDocuments
          key={props.capsuleId}
          capsuleId={props.capsuleId}
          empty={needsInitialDocuments}
          disabled={actionDisabled}
          onAdded={added.handleAdded}
          onAddStart={added.handleAddStart}
          {...connectOverride}
        />
      ) : null}
      {added.addedSource !== null ? (
        <p role="status" aria-live="polite" className={detailStyles.sourceSetupDescription}>
          {t("localKnowledge.detail.connect.connected", { source: added.addedSource })}
        </p>
      ) : null}
      {added.showSearchModelHint ? (
        <SearchModelHint onOpenModelSettings={props.onOpenModelSettings} />
      ) : null}
    </>
  );
}

function MaintenancePart({
  props,
  actions,
  actionDisabled,
}: Pick<PartProps, "props" | "actions" | "actionDisabled">): ReactNode {
  const t = useTranslate();
  const hasDocuments = props.sourceCount > 0;
  return (
    <section aria-labelledby="lkd-maintenance-heading" className="lkd-status-section">
      {/* The Technical details row already shows "Maintenance"; the heading stays for screen readers. */}
      <h3 id="lkd-maintenance-heading" className="sr-only">
        {t("localKnowledge.detail.actions.maintenance")}
      </h3>
      <p className="lkd-limit-note">{t("localKnowledge.detail.help.maintenance")}</p>
      <MaintenanceActionsGroup
        capsuleDisplayName={props.capsuleDisplayName}
        showSourceActions={hasDocuments}
        reembedRecommended={hasDocuments && !(props.vectorCompatible ?? true)}
        contextualRebuildRequired={props.contextualRebuildRequired ?? false}
        actionDisabled={actionDisabled}
        onAction={actions.open}
        t={t}
      />
    </section>
  );
}

function DialogsPart({
  props,
  actions,
  nextStepRef,
}: Pick<PartProps, "props" | "actions" | "nextStepRef">): ReactNode {
  const { confirm, busy, pendingDeleteResponse } = actions;
  return (
    <>
      {confirm?.kind === "delete" ? (
        // One delete behaviour for the overview row and this page: asked once, no typed name.
        <DeletePodDialog
          target={{ kind: "pod", name: props.capsuleDisplayName, ...props.deleteDetails }}
          busy={busy}
          error={actions.actionError}
          onConfirm={actions.confirmCurrent}
          onCancel={actions.cancel}
        />
      ) : null}
      {confirm !== null && confirm.kind !== "delete" ? (
        <ConfirmModal
          kind={confirm.kind}
          nextStepRef={nextStepRef}
          onConfirm={actions.confirmCurrent}
          onCancel={actions.cancel}
        />
      ) : null}
      {pendingDeleteResponse !== null ? (
        <AffectedSetsNotice
          affectedCapsuleSetCount={pendingDeleteResponse.affectedCapsuleSetIds?.length ?? 0}
          onContinue={actions.continueAfterDelete}
        />
      ) : null}
    </>
  );
}

function processingStateNeedsAction(kind: PodRowStateKind | undefined): boolean {
  return kind === "paused" || kind === "interrupted" || kind === "needs-processing";
}

// Process now (Continue when paused) is offered while the pod is not ready to answer: never
// processed, paused, stale, failed, or processed with a search model that is no longer active.
function processNowDue(props: CapsuleActionsProps, indexBusy: boolean): boolean {
  const canReadSource = props.sourceCount > 0 || props.connectorAuthRef !== undefined;
  if (!canReadSource || indexBusy || props.searchModelAvailable === false) return false;
  // Interrupted by Keiko's end: the page's hint continues the kept run; a new run would start over.
  // A sync cannot be continued: it is started again.
  if (props.interrupted === true && props.connectorAuthRef === undefined) return false;
  return (
    processingStateNeedsAction(props.podStateKind) ||
    props.lifecycleState !== "ready" ||
    props.vectorCompatible === false
  );
}

function answersMeanwhile(props: CapsuleActionsProps, live: CapsuleDetail | null): boolean {
  return live === null
    ? podKeepsAnswering(props.lifecycleState, props)
    : podKeepsAnswering(live.capsule.lifecycleState, live.health);
}

// A pod answers when it is ready, partly read with the rest searchable, or processed again while the
// server says that its index still answers. A paused run can leave a complete index in place.
function podCanAnswer(props: CapsuleActionsProps, live: CapsuleDetail | null): boolean {
  // A run that was cut off leaves the index the server says it may answer from.
  const { podStateKind } = props;
  if (
    podStateKind === "processing" ||
    podStateKind === "interrupted" ||
    podStateKind === "paused" ||
    live !== null
  )
    return answersMeanwhile(props, live);
  if (props.podStateKind !== undefined) {
    return props.podStateKind === "ready" || props.podStateKind === "partly-read";
  }
  return props.lifecycleState === "ready" && (props.vectorCompatible ?? true);
}

function HeaderPart({
  part: { props, actions, run, sync, actionDisabled, nextStepRef },
  liveDetail,
}: {
  readonly part: PartProps;
  readonly liveDetail: CapsuleDetail | null;
}): ReactNode {
  const t = useTranslate();
  const next: NextStepProps = {
    nextStepRef,
    indexBusy: run.indexBusy,
    pausing: run.pausing,
    showProcessNow: processNowDue(props, run.indexBusy),
    continueLabel: props.podStateKind === "paused" || props.podStateKind === "interrupted",
    onIndex: () => void run.start(),
    onPause: () => void run.pause(),
    t,
  };
  return (
    <HeaderActions
      capsuleId={props.capsuleId}
      capsuleDisplayName={props.capsuleDisplayName}
      lifecycleState={props.lifecycleState}
      hasDocuments={props.sourceCount > 0}
      canAnswer={podCanAnswer(props, liveDetail)}
      next={next}
      sync={sync}
      actionDisabled={actionDisabled}
      deleteDisabled={actions.busy || props.lifecycleState === "deleting"}
      onAction={actions.open}
      t={t}
    />
  );
}

export function CapsuleActions(props: CapsuleActionsProps): ReactNode {
  const [progress, setProgress] = useState<ProgressState | null>(null);
  const shared = { progress, setProgress };
  const followRun = useRef<ProcessingRun["follow"] | null>(null);
  const sync = usePodSyncStep(props);
  const actions = withSyncForRuns(useConfirmedActions(props, followRun), sync);
  const run = useProcessingRun(props, shared);
  useEffect(() => {
    followRun.current = run.follow;
  });
  const processing = run.indexBusy || props.lifecycleState === "indexing" || sync?.running === true;
  const actionDisabled = actions.busy || processing;
  const nextStepRef = useRef<HTMLButtonElement>(null);
  const part: PartProps = { props, actions, run, progress, sync, actionDisabled, nextStepRef };
  const liveDetail = run.indexBusy ? (progress?.detail ?? null) : null;
  const parts: CapsuleActionsParts = {
    nextStepRef,
    actionDisabled,
    requestAction: actions.open,
    liveDetail,
    headerActions: <HeaderPart part={part} liveDetail={liveDetail} />,
    run: <RunPart {...part} />,
    documents: <DocumentsPart part={part} processing={processing} />,
    maintenance: <MaintenancePart {...part} />,
    dialogs: <DialogsPart {...part} />,
  };
  return (props.layout ?? DefaultLayout)(parts);
}
